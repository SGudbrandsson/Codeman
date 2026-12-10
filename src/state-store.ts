/**
 * @fileoverview Persistent JSON state storage for Codeman.
 *
 * Persists application state with debounced writes (500ms) to prevent excessive disk I/O.
 * State is split into two files:
 * - `~/.codeman/state.json` — main app state (sessions, tasks, config, global stats)
 * - `~/.codeman/state-inner.json` — Ralph loop state per session (changes rapidly)
 *
 * Key exports:
 * - `StateStore` class — singleton store with circuit breaker for save failures
 * - `getStore(filePath?)` — factory/singleton accessor
 *
 * Key methods: `getState()`, `getSessions()`, `setSession()`, `getConfig()`,
 * `setConfig()`, `getGlobalStats()`, `getAggregateStats()`, `getTokenStats()`,
 * `getDailyStats()`, `getRalphState()`, `setRalphState()`, `save()`, `saveNow()`
 *
 * Auto-migrates legacy `~/.claudeman/` → `~/.codeman/` on first load.
 *
 * @dependencies types (AppState, RalphSessionState, GlobalStats, TokenStats),
 *   utils (Debouncer, MAX_SESSION_TOKENS)
 * @consumedby session-manager, ralph-loop, web/server, respawn-controller,
 *   hooks-config, and most subsystems
 *
 * @module state-store
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync, copyFileSync } from 'node:fs';
import { writeFile, rename, unlink, copyFile, access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  AppState,
  createInitialState,
  RalphSessionState,
  createInitialRalphSessionState,
  GlobalStats,
  createInitialGlobalStats,
  TokenStats,
  TokenUsageEntry,
  AgentProfile,
} from './types.js';
import { Debouncer, MAX_SESSION_TOKENS } from './utils/index.js';
import { assertNotRealCodemanPath } from './utils/test-home-guard.js';

/** Debounce delay for batching state writes (ms) */
const SAVE_DEBOUNCE_MS = 500;

/**
 * Persistent JSON state storage with debounced writes.
 *
 * State is automatically loaded on construction and saved with 500ms
 * debouncing to batch rapid updates into single disk writes.
 *
 * @example
 * ```typescript
 * const store = new StateStore();
 *
 * // Read state
 * const sessions = store.getState().sessions;
 *
 * // Modify and save
 * store.getState().sessions[id] = sessionState;
 * store.save();  // Debounced - won't write immediately
 *
 * // Force immediate write
 * store.saveNow();
 * ```
 */
/** Maximum consecutive save failures before circuit breaker opens */
export const MAX_CONSECUTIVE_FAILURES = 3;
/** Cooldown before the first half-open retry after the breaker opens */
export const CIRCUIT_BREAKER_BASE_COOLDOWN_MS = 30_000;
/** Upper bound for the exponentially backed-off cooldown */
export const CIRCUIT_BREAKER_MAX_COOLDOWN_MS = 300_000;

export class StateStore {
  private state: AppState;
  private filePath: string;
  private saveDeb = new Debouncer(SAVE_DEBOUNCE_MS);
  private dirty: boolean = false;
  private dirtySessions = new Set<string>();
  private cachedSessionJsons = new Map<string, string>();

  // Inner state storage (separate from main state to reduce write frequency)
  private ralphStates: Map<string, RalphSessionState> = new Map();
  private ralphStatePath: string;
  private ralphStateSaveDeb = new Debouncer(SAVE_DEBOUNCE_MS);
  private ralphStateDirty: boolean = false;

  // Circuit breaker for save failures (prevents hammering disk on persistent errors)
  // Half-open: once the cooldown elapses the next save is attempted as a probe; a failed
  // probe doubles the cooldown (capped), a successful one closes the breaker.
  private consecutiveSaveFailures: number = 0;
  private circuitBreakerOpen: boolean = false;
  private breakerCooldownMs: number = CIRCUIT_BREAKER_BASE_COOLDOWN_MS;
  private breakerNextRetryAt: number = 0;
  private breakerSkipWarned: boolean = false;
  private lastSaveError: string | null = null;
  private breakerRetryTimer: ReturnType<typeof setTimeout> | null = null;

  // Guard against concurrent saveNowAsync() calls (debounce can race with in-flight write)
  private _saveInFlight: Promise<void> | null = null;

  constructor(filePath?: string) {
    // Under vitest, refuse the REAL ~/.codeman before ANY fs access (incl. the legacy
    // migration below, which renames directories in the home dir).
    assertNotRealCodemanPath(filePath || join(homedir(), '.codeman', 'state.json'), 'StateStore');
    // Migrate legacy data directory (~/.claudeman → ~/.codeman)
    if (!filePath) {
      const legacyDir = join(homedir(), '.claudeman');
      const newDir = join(homedir(), '.codeman');
      assertNotRealCodemanPath(newDir, 'StateStore legacy dir migration');
      if (existsSync(legacyDir) && !existsSync(newDir)) {
        console.log(`[state-store] Migrating data directory: ${legacyDir} → ${newDir}`);
        renameSync(legacyDir, newDir);
      }
      const legacyCasesDir = join(homedir(), 'claudeman-cases');
      const newCasesDir = join(homedir(), 'codeman-cases');
      assertNotRealCodemanPath(newCasesDir, 'StateStore legacy cases migration');
      if (existsSync(legacyCasesDir) && !existsSync(newCasesDir)) {
        console.log(`[state-store] Migrating cases directory: ${legacyCasesDir} → ${newCasesDir}`);
        renameSync(legacyCasesDir, newCasesDir);
      }
    }

    this.filePath = filePath || join(homedir(), '.codeman', 'state.json');
    this.ralphStatePath = this.filePath.replace('.json', '-inner.json');
    this.state = this.load();
    this.state.config.stateFilePath = this.filePath;
    // Pre-populate session cache for loaded state
    for (const [id, session] of Object.entries(this.state.sessions)) {
      this.cachedSessionJsons.set(id, JSON.stringify(session));
    }
    this.loadRalphStates();
  }

  private ensureDir(): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      // Use restrictive permissions (0o700) - owner only can read/write/traverse
      // State files may contain sensitive session data
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  private load(): AppState {
    // Try main file first, then .bak fallback
    for (const path of [this.filePath, this.filePath + '.bak']) {
      try {
        if (existsSync(path)) {
          const data = readFileSync(path, 'utf-8');
          const parsed = JSON.parse(data) as Partial<AppState>;
          const initial = createInitialState();
          const result = {
            ...initial,
            ...parsed,
            sessions: { ...parsed.sessions },
            tasks: { ...parsed.tasks },
            ralphLoop: { ...initial.ralphLoop, ...parsed.ralphLoop },
            config: { ...initial.config, ...parsed.config },
            // Migration guard: ensure agents map is present for pre-agent-profiles state files
            agents: { ...initial.agents, ...parsed.agents },
          };
          if (path !== this.filePath) {
            console.warn(`[StateStore] Recovered state from backup: ${path}`);
          }
          return result;
        }
      } catch (err) {
        console.error(`Failed to load state from ${path}:`, err);
      }
    }
    return createInitialState();
  }

  /**
   * Schedules a debounced save.
   * Multiple calls within 500ms are batched into a single disk write.
   * Uses async I/O to avoid blocking the event loop.
   */
  save(): void {
    this.dirty = true;
    if (this.saveDeb.isPending) return; // Already scheduled
    this.saveDeb.schedule(() => {
      this.saveNowAsync().catch((err) => {
        console.error('[StateStore] Async save failed:', err);
      });
    });
  }

  /**
   * Async version of saveNow — used by the debounced save() path.
   * Uses non-blocking fs.promises to avoid blocking the event loop during
   * the debounced write cycle. For synchronous shutdown flush, use saveNow().
   *
   * Guards against concurrent execution: if a save is already in flight,
   * waits for it to complete then re-checks dirty flag before starting another.
   */
  async saveNowAsync(): Promise<void> {
    if (this._saveInFlight) {
      await this._saveInFlight;
      // After waiting, re-check if still dirty (the previous save may have handled it)
      if (!this.dirty) return;
    }
    this._saveInFlight = this._doSaveAsync();
    try {
      await this._saveInFlight;
    } finally {
      this._saveInFlight = null;
    }
  }

  /**
   * Assemble JSON string with incremental per-session caching.
   * Only dirty sessions are re-serialized; clean sessions use cached JSON fragments.
   */
  private assembleStateJson(): string {
    // Re-serialize dirty sessions and update cache
    for (const id of this.dirtySessions) {
      const session = this.state.sessions[id];
      if (session) {
        this.cachedSessionJsons.set(id, JSON.stringify(session));
      } else {
        this.cachedSessionJsons.delete(id);
      }
    }
    this.dirtySessions.clear();

    // Build sessions object from cached fragments
    const sessionParts: string[] = [];
    for (const [id, session] of Object.entries(this.state.sessions)) {
      let json = this.cachedSessionJsons.get(id);
      if (!json) {
        // Session not in cache (loaded from disk or set via direct state mutation)
        json = JSON.stringify(session);
        this.cachedSessionJsons.set(id, json);
      }
      sessionParts.push(`${JSON.stringify(id)}:${json}`);
    }

    // Prune stale cache entries (sessions removed via direct state mutation)
    if (this.cachedSessionJsons.size > Object.keys(this.state.sessions).length) {
      for (const cachedId of this.cachedSessionJsons.keys()) {
        if (!(cachedId in this.state.sessions)) {
          this.cachedSessionJsons.delete(cachedId);
        }
      }
    }

    // Build final JSON: sessions from cache, everything else re-serialized (tiny)
    const sessionsJson = `{${sessionParts.join(',')}}`;

    // Serialize non-session fields individually (they're small)
    const parts: string[] = [
      `"sessions":${sessionsJson}`,
      `"tasks":${JSON.stringify(this.state.tasks)}`,
      `"ralphLoop":${JSON.stringify(this.state.ralphLoop)}`,
      `"config":${JSON.stringify(this.state.config)}`,
    ];

    // Optional fields
    if (this.state.globalStats) {
      parts.push(`"globalStats":${JSON.stringify(this.state.globalStats)}`);
    }
    if (this.state.tokenStats) {
      parts.push(`"tokenStats":${JSON.stringify(this.state.tokenStats)}`);
    }
    if (this.state.activeSessionId !== undefined) {
      parts.push(`"activeSessionId":${JSON.stringify(this.state.activeSessionId)}`);
    }
    parts.push(`"agents":${JSON.stringify(this.state.agents ?? {})}`);

    return `{${parts.join(',')}}`;
  }

  private async _doSaveAsync(): Promise<void> {
    this.saveDeb.cancel();
    if (!this.dirty) {
      return;
    }

    // Circuit breaker: skip writes during the cooldown; after it, attempt a half-open probe
    if (this.shouldSkipSave(false)) {
      return;
    }

    this.ensureDir();

    const tempPath = this.filePath + '.tmp';
    const backupPath = this.filePath + '.bak';
    let json: string;

    // Step 1: Serialize state (validates it's JSON-safe)
    try {
      json = this.assembleStateJson();
    } catch (assembleErr) {
      // Fallback to full serialization if incremental assembly fails
      console.warn('[StateStore] assembleStateJson failed, falling back to full serialize:', assembleErr);
      this.cachedSessionJsons.clear();
      this.dirtySessions.clear();
      try {
        json = JSON.stringify(this.state);
      } catch (err) {
        this.recordSaveFailure(err, 'serialize');
        return;
      }
    }

    // Clear dirty flag BEFORE async I/O so mutations during write re-set it.
    // The state snapshot is already captured in `json` above.
    this.dirty = false;

    // Step 2: Create backup via file copy (async, no read+parse+write)
    try {
      await access(this.filePath);
      await copyFile(this.filePath, backupPath);
    } catch {
      // Backup failed or file doesn't exist yet - continue with write
    }

    // Step 3: Atomic write: write to temp file, then rename (async)
    try {
      await writeFile(tempPath, json, 'utf-8');
      await rename(tempPath, this.filePath);

      this.recordSaveSuccess();
    } catch (err) {
      // Re-mark dirty so the data is retried on the next save cycle
      this.dirty = true;

      // Try to clean up temp file on error
      try {
        await unlink(tempPath);
      } catch {
        // Temp file may not exist
      }

      this.recordSaveFailure(err, 'write');
    }
  }

  /**
   * Synchronous immediate write to disk using atomic write pattern.
   * Used by flushAll() during shutdown when async is not appropriate.
   * Prefer saveNowAsync() for normal operation.
   *
   * @param opts.force - Attempt the write even while the circuit breaker is open and
   *   cooling down (used by flush()/flushAll() so shutdown always tries to persist).
   */
  saveNow(opts: { force?: boolean } = {}): void {
    this.saveDeb.cancel();
    if (!this.dirty) {
      return;
    }

    if (this.shouldSkipSave(opts.force === true)) {
      return;
    }

    this.ensureDir();

    const tempPath = this.filePath + '.tmp';
    const backupPath = this.filePath + '.bak';
    let json: string;

    try {
      json = this.assembleStateJson();
    } catch (assembleErr) {
      // Fallback to full serialization if incremental assembly fails
      console.warn('[StateStore] assembleStateJson failed, falling back to full serialize:', assembleErr);
      this.cachedSessionJsons.clear();
      this.dirtySessions.clear();
      try {
        json = JSON.stringify(this.state);
      } catch (err) {
        this.recordSaveFailure(err, 'serialize');
        return;
      }
    }

    // Backup via atomic copy (avoids reading entire file into memory)
    try {
      if (existsSync(this.filePath)) {
        copyFileSync(this.filePath, backupPath);
      }
    } catch {
      // Backup failed - continue with write
    }

    try {
      writeFileSync(tempPath, json, 'utf-8');
      renameSync(tempPath, this.filePath);
      // Clear dirty flag only AFTER successful write
      this.dirty = false;
      this.recordSaveSuccess();
    } catch (err) {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath);
      } catch {
        /* ignore */
      }
      this.recordSaveFailure(err, 'write');
    }
  }

  /**
   * Circuit breaker gate shared by both save paths. Returns true when the save must be
   * skipped: the breaker is open and its cooldown has not elapsed (and the caller did not
   * force the write). Once the cooldown elapses the save proceeds as a half-open probe.
   * Skipped saves warn at most once per cooldown window and ensure a retry is scheduled.
   */
  private shouldSkipSave(force: boolean): boolean {
    if (!this.circuitBreakerOpen || force) return false;
    const remaining = this.breakerNextRetryAt - Date.now();
    if (remaining <= 0) {
      console.log('[StateStore] Circuit breaker HALF-OPEN - attempting save');
      return false;
    }
    if (!this.breakerSkipWarned) {
      this.breakerSkipWarned = true;
      console.warn(
        `[StateStore] Circuit breaker open - skipping saves for ${Math.ceil(remaining / 1000)}s ` +
          `(${this.consecutiveSaveFailures} consecutive failures; last error: ${this.lastSaveError ?? 'unknown'})`
      );
    }
    this.scheduleBreakerRetry();
    return true;
  }

  /** Logs the real error and opens (or backs off) the circuit breaker as needed. */
  private recordSaveFailure(err: unknown, kind: 'serialize' | 'write'): void {
    console.error(
      kind === 'serialize'
        ? '[StateStore] Failed to serialize state (circular reference or invalid data):'
        : '[StateStore] Failed to write state file:',
      err
    );
    this.consecutiveSaveFailures++;
    this.lastSaveError = err instanceof Error ? err.message : String(err);

    if (this.circuitBreakerOpen) {
      // Failed half-open probe (or forced flush): back off exponentially
      this.breakerCooldownMs = Math.min(this.breakerCooldownMs * 2, CIRCUIT_BREAKER_MAX_COOLDOWN_MS);
    } else if (this.consecutiveSaveFailures >= MAX_CONSECUTIVE_FAILURES) {
      this.circuitBreakerOpen = true;
      this.breakerCooldownMs = CIRCUIT_BREAKER_BASE_COOLDOWN_MS;
    } else {
      return;
    }
    this.breakerNextRetryAt = Date.now() + this.breakerCooldownMs;
    this.breakerSkipWarned = false;
    console.error(
      `[StateStore] Circuit breaker OPEN - ${kind} failing repeatedly; retrying in ${this.breakerCooldownMs / 1000}s`
    );
    this.scheduleBreakerRetry();
  }

  /** Resets failure tracking after a successful write and closes the breaker. */
  private recordSaveSuccess(): void {
    this.consecutiveSaveFailures = 0;
    this.lastSaveError = null;
    this.breakerCooldownMs = CIRCUIT_BREAKER_BASE_COOLDOWN_MS;
    this.breakerSkipWarned = false;
    this.clearBreakerRetryTimer();
    if (this.circuitBreakerOpen) {
      console.log('[StateStore] Circuit breaker CLOSED - save succeeded');
      this.circuitBreakerOpen = false;
    }
  }

  /**
   * Ensures pending dirty state is retried once the cooldown elapses, even if no further
   * save() calls arrive. The timer is unref'd so it never keeps the process alive.
   */
  private scheduleBreakerRetry(): void {
    if (this.breakerRetryTimer) return;
    const delay = Math.max(0, this.breakerNextRetryAt - Date.now());
    this.breakerRetryTimer = setTimeout(() => {
      this.breakerRetryTimer = null;
      if (!this.dirty) return;
      this.saveNowAsync().catch((err) => {
        console.error('[StateStore] Circuit breaker retry save failed:', err);
      });
    }, delay);
    this.breakerRetryTimer.unref?.();
  }

  private clearBreakerRetryTimer(): void {
    if (this.breakerRetryTimer) {
      clearTimeout(this.breakerRetryTimer);
      this.breakerRetryTimer = null;
    }
  }

  /** Circuit breaker status (for diagnostics / health endpoints). */
  getSaveHealth(): {
    circuitBreakerOpen: boolean;
    consecutiveFailures: number;
    lastError: string | null;
    nextRetryAt: number | null;
  } {
    return {
      circuitBreakerOpen: this.circuitBreakerOpen,
      consecutiveFailures: this.consecutiveSaveFailures,
      lastError: this.lastSaveError,
      nextRetryAt: this.circuitBreakerOpen ? this.breakerNextRetryAt : null,
    };
  }

  /**
   * Attempt to recover state from backup file.
   * Call this if main state file is corrupt.
   */
  recoverFromBackup(): boolean {
    const backupPath = this.filePath + '.bak';
    try {
      if (existsSync(backupPath)) {
        const backupContent = readFileSync(backupPath, 'utf-8');
        const parsed = JSON.parse(backupContent) as Partial<AppState>;
        const initial = createInitialState();
        this.state = {
          ...initial,
          ...parsed,
          sessions: { ...parsed.sessions },
          tasks: { ...parsed.tasks },
          ralphLoop: { ...initial.ralphLoop, ...parsed.ralphLoop },
          config: { ...initial.config, ...parsed.config },
        };
        console.log('[StateStore] Successfully recovered state from backup');
        // Reset circuit breaker after successful recovery
        this.resetBreakerState();
        return true;
      }
    } catch (err) {
      console.error('[StateStore] Failed to recover from backup:', err);
    }
    return false;
  }

  /**
   * Reset the circuit breaker (for manual intervention).
   */
  resetCircuitBreaker(): void {
    this.resetBreakerState();
    console.log('[StateStore] Circuit breaker manually reset');
  }

  private resetBreakerState(): void {
    this.circuitBreakerOpen = false;
    this.consecutiveSaveFailures = 0;
    this.breakerCooldownMs = CIRCUIT_BREAKER_BASE_COOLDOWN_MS;
    this.breakerNextRetryAt = 0;
    this.breakerSkipWarned = false;
    this.lastSaveError = null;
    this.clearBreakerRetryTimer();
  }

  /**
   * Flushes any pending main state save. Call before shutdown.
   * Always attempts the write, even while the circuit breaker is open.
   */
  flush(): void {
    this.saveNow({ force: true });
  }

  /** Returns the full application state object. */
  getState(): AppState {
    return this.state;
  }

  /** Returns all session states keyed by session ID. */
  getSessions() {
    return this.state.sessions;
  }

  /** Returns a session state by ID, or null if not found. */
  getSession(id: string) {
    return this.state.sessions[id] ?? null;
  }

  /** Sets a session state and triggers a debounced save. */
  setSession(id: string, session: AppState['sessions'][string]) {
    this.state.sessions[id] = session;
    this.dirtySessions.add(id);
    this.save();
  }

  /** Removes a session state and triggers a debounced save. */
  removeSession(id: string) {
    delete this.state.sessions[id];
    this.cachedSessionJsons.delete(id);
    this.dirtySessions.delete(id);
    this.save();
  }

  /**
   * Cleans up stale sessions from state that don't have corresponding active sessions.
   * @param activeSessionIds - Set of currently active session IDs
   * @returns Number of sessions cleaned up
   */
  cleanupStaleSessions(activeSessionIds: Set<string>): {
    count: number;
    cleaned: Array<{ id: string; name?: string }>;
  } {
    const allSessionIds = Object.keys(this.state.sessions);
    const cleaned: Array<{ id: string; name?: string }> = [];

    for (const sessionId of allSessionIds) {
      if (!activeSessionIds.has(sessionId)) {
        const sessionData = this.state.sessions[sessionId];
        // Archived sessions are intentionally absent from the active sessions Map —
        // they must be preserved in state.json so the chain history survives restarts.
        if (sessionData?.status === 'archived') continue;
        const name = sessionData?.name;
        cleaned.push({ id: sessionId, name });
        delete this.state.sessions[sessionId];
        this.cachedSessionJsons.delete(sessionId);
        this.dirtySessions.delete(sessionId);
        // Also clean up Ralph state for this session
        this.ralphStates.delete(sessionId);
      }
    }

    if (cleaned.length > 0) {
      console.log(`[StateStore] Cleaned up ${cleaned.length} stale session(s) from state`);
      this.save();
    }

    return { count: cleaned.length, cleaned };
  }

  /** Returns all task states keyed by task ID. */
  getTasks() {
    return this.state.tasks;
  }

  /** Returns a task state by ID, or null if not found. */
  getTask(id: string) {
    return this.state.tasks[id] ?? null;
  }

  /** Sets a task state and triggers a debounced save. */
  setTask(id: string, task: AppState['tasks'][string]) {
    this.state.tasks[id] = task;
    this.save();
  }

  /** Removes a task state and triggers a debounced save. */
  removeTask(id: string) {
    delete this.state.tasks[id];
    this.save();
  }

  /** Returns the Ralph Loop state. */
  getRalphLoopState() {
    return this.state.ralphLoop;
  }

  /** Updates Ralph Loop state (partial merge) and triggers a debounced save. */
  setRalphLoopState(ralphLoop: Partial<AppState['ralphLoop']>) {
    this.state.ralphLoop = { ...this.state.ralphLoop, ...ralphLoop };
    this.save();
  }

  /** Returns the application configuration. */
  getConfig() {
    return this.state.config;
  }

  /** In-memory cache for settings.json — loaded lazily, avoids repeated disk reads. */
  private _settingsCache: Record<string, unknown> | null = null;

  /** Returns user settings from ~/.codeman/settings.json, or {} if not found. Uses in-memory cache after first load. */
  getSettings(): Record<string, unknown> {
    if (this._settingsCache !== null) {
      return this._settingsCache;
    }
    const settingsPath = join(homedir(), '.codeman', 'settings.json');
    try {
      this._settingsCache = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
    } catch {
      this._settingsCache = {};
    }
    return this._settingsCache;
  }

  /** Invalidates the in-memory settings cache so the next getSettings() re-reads from disk. */
  invalidateSettingsCache(): void {
    this._settingsCache = null;
  }

  /** Updates configuration (partial merge) and triggers a debounced save. */
  setConfig(config: Partial<AppState['config']>) {
    this.state.config = { ...this.state.config, ...config };
    this.save();
  }

  getActiveSessionId(): string | null {
    return this.getState().activeSessionId ?? null;
  }

  setActiveSessionId(id: string | null): void {
    this.getState().activeSessionId = id;
    this.save();
  }

  // ========== Agent Methods ==========

  /** Returns an agent profile by ID, or undefined if not found. */
  getAgent(agentId: string): AgentProfile | undefined {
    return this.state.agents?.[agentId];
  }

  /** Upserts an agent profile and triggers a debounced save. */
  setAgent(profile: AgentProfile): void {
    if (!this.state.agents) {
      this.state.agents = {};
    }
    this.state.agents[profile.agentId] = profile;
    this.save();
  }

  /** Returns all agent profiles as an array. */
  listAgents(): AgentProfile[] {
    if (!this.state.agents) return [];
    return Object.values(this.state.agents);
  }

  /** Removes an agent profile and triggers a debounced save. */
  deleteAgent(agentId: string): void {
    if (this.state.agents) {
      delete this.state.agents[agentId];
      this.save();
    }
  }

  /** Alias for deleteAgent (backward compat with agent-routes). */
  removeAgent(agentId: string): void {
    this.deleteAgent(agentId);
  }

  /** Resets all state to initial values and saves immediately. */
  reset(): void {
    this.state = createInitialState();
    this.state.config.stateFilePath = this.filePath;
    this.ralphStates.clear();
    this.cachedSessionJsons.clear();
    this.dirtySessions.clear();
    this.saveNow(); // Immediate save for reset operations
    this.saveRalphStatesNow();
  }

  // ========== Global Stats Methods ==========

  /** Returns global stats, creating initial stats if needed. */
  getGlobalStats(): GlobalStats {
    if (!this.state.globalStats) {
      this.state.globalStats = createInitialGlobalStats();
    }
    return this.state.globalStats;
  }

  /**
   * Adds tokens and cost to global stats.
   * Call when a session is deleted to preserve its usage in lifetime stats.
   */
  addToGlobalStats(inputTokens: number, outputTokens: number, cost: number): void {
    // Sanity check: reject absurdly large values
    if (inputTokens > MAX_SESSION_TOKENS || outputTokens > MAX_SESSION_TOKENS) {
      console.warn(`[StateStore] Rejected absurd global stats: input=${inputTokens}, output=${outputTokens}`);
      return;
    }
    // Reject negative values
    if (inputTokens < 0 || outputTokens < 0 || cost < 0) {
      console.warn(
        `[StateStore] Rejected negative global stats: input=${inputTokens}, output=${outputTokens}, cost=${cost}`
      );
      return;
    }

    const stats = this.getGlobalStats();
    stats.totalInputTokens += inputTokens;
    stats.totalOutputTokens += outputTokens;
    stats.totalCost += cost;
    stats.lastUpdatedAt = Date.now();
    this.save();
  }

  /** Increments the total sessions created counter. */
  incrementSessionsCreated(): void {
    const stats = this.getGlobalStats();
    stats.totalSessionsCreated += 1;
    stats.lastUpdatedAt = Date.now();
    this.save();
  }

  /**
   * Returns aggregate stats combining global (deleted sessions) + active sessions.
   * @param activeSessions Map of active session states
   */
  getAggregateStats(
    activeSessions: Record<string, { inputTokens?: number; outputTokens?: number; totalCost?: number }>
  ): {
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCost: number;
    totalSessionsCreated: number;
    activeSessionsCount: number;
  } {
    const global = this.getGlobalStats();
    let activeInput = 0;
    let activeOutput = 0;
    let activeCost = 0;
    let activeCount = 0;

    for (const session of Object.values(activeSessions)) {
      activeInput += session.inputTokens ?? 0;
      activeOutput += session.outputTokens ?? 0;
      activeCost += session.totalCost ?? 0;
      activeCount++;
    }

    return {
      totalInputTokens: global.totalInputTokens + activeInput,
      totalOutputTokens: global.totalOutputTokens + activeOutput,
      totalCost: global.totalCost + activeCost,
      totalSessionsCreated: global.totalSessionsCreated,
      activeSessionsCount: activeCount,
    };
  }

  // ========== Token Stats Methods (Daily Tracking) ==========

  /** Maximum days to keep in daily history */
  private static readonly MAX_DAILY_HISTORY = 30;

  /**
   * Get or initialize token stats from state.
   */
  getTokenStats(): TokenStats {
    if (!this.state.tokenStats) {
      this.state.tokenStats = {
        daily: [],
        lastUpdated: Date.now(),
      };
    }
    return this.state.tokenStats;
  }

  /**
   * Get today's date string in YYYY-MM-DD format.
   */
  private getTodayDateString(): string {
    const now = new Date();
    return now.toISOString().split('T')[0];
  }

  /**
   * Calculate estimated cost from tokens using Claude Opus pricing.
   * Input: $15/M tokens, Output: $75/M tokens
   */
  private calculateEstimatedCost(inputTokens: number, outputTokens: number): number {
    const inputCost = (inputTokens / 1000000) * 15;
    const outputCost = (outputTokens / 1000000) * 75;
    return inputCost + outputCost;
  }

  // Track unique sessions per day for accurate session count
  private dailySessionIds: Set<string> = new Set();
  private dailySessionDate: string = '';

  /**
   * Record token usage for today.
   * Accumulates tokens to today's entry, creating it if needed.
   * @param inputTokens Input tokens to add
   * @param outputTokens Output tokens to add
   * @param sessionId Optional session ID for unique session counting
   */
  recordDailyUsage(inputTokens: number, outputTokens: number, sessionId?: string): void {
    if (inputTokens <= 0 && outputTokens <= 0) return;

    // Sanity check: reject absurdly large values (max 1M tokens per recording)
    // Claude's context window is ~200k, so 1M per recording is already very generous
    const MAX_TOKENS_PER_RECORDING = 1_000_000;
    if (inputTokens > MAX_TOKENS_PER_RECORDING || outputTokens > MAX_TOKENS_PER_RECORDING) {
      console.warn(`[StateStore] Rejected absurd token values: input=${inputTokens}, output=${outputTokens}`);
      return;
    }

    const stats = this.getTokenStats();
    const today = this.getTodayDateString();

    // Reset daily session tracking on date change
    if (this.dailySessionDate !== today) {
      this.dailySessionIds.clear();
      this.dailySessionDate = today;
    }

    // Find or create today's entry
    let todayEntry = stats.daily.find((e) => e.date === today);
    if (!todayEntry) {
      todayEntry = {
        date: today,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCost: 0,
        sessions: 0,
      };
      stats.daily.unshift(todayEntry); // Add to front (most recent first)
    }

    // Accumulate tokens
    todayEntry.inputTokens += inputTokens;
    todayEntry.outputTokens += outputTokens;
    todayEntry.estimatedCost = this.calculateEstimatedCost(todayEntry.inputTokens, todayEntry.outputTokens);

    // Only increment session count for unique sessions
    if (sessionId && !this.dailySessionIds.has(sessionId)) {
      this.dailySessionIds.add(sessionId);
      todayEntry.sessions = this.dailySessionIds.size;
    }

    // Prune old entries (keep last 30 days)
    if (stats.daily.length > StateStore.MAX_DAILY_HISTORY) {
      stats.daily = stats.daily.slice(0, StateStore.MAX_DAILY_HISTORY);
    }

    stats.lastUpdated = Date.now();
    this.save();
  }

  /**
   * Get daily stats for display.
   * @param days Number of days to return (default: 30)
   * @returns Array of daily entries, most recent first
   */
  getDailyStats(days: number = 30): TokenUsageEntry[] {
    const stats = this.getTokenStats();
    return stats.daily.slice(0, days);
  }

  // ========== Inner State Methods (Ralph Loop tracking) ==========

  private loadRalphStates(): void {
    try {
      if (existsSync(this.ralphStatePath)) {
        const data = readFileSync(this.ralphStatePath, 'utf-8');
        const parsed = JSON.parse(data) as Record<string, RalphSessionState>;
        for (const [sessionId, state] of Object.entries(parsed)) {
          this.ralphStates.set(sessionId, state);
        }
      }
    } catch (err) {
      console.error('Failed to load inner states:', err);
    }
  }

  // Debounced save for inner states
  private saveRalphStates(): void {
    this.ralphStateDirty = true;
    if (this.ralphStateSaveDeb.isPending) return; // Already scheduled
    this.ralphStateSaveDeb.schedule(() => {
      this.saveRalphStatesNow();
    });
  }

  /**
   * Immediate save for inner states using atomic write pattern.
   * Writes to temp file first, then renames to prevent corruption on crash.
   */
  private saveRalphStatesNow(): void {
    this.ralphStateSaveDeb.cancel();
    if (!this.ralphStateDirty) {
      return;
    }
    // Clear dirty flag only on success to enable retry on failure
    this.ensureDir();
    const data = Object.fromEntries(this.ralphStates);
    // Atomic write: write to temp file, then rename (atomic on POSIX)
    const tempPath = this.ralphStatePath + '.tmp';
    let json: string;
    try {
      json = JSON.stringify(data);
    } catch (err) {
      console.error('[StateStore] Failed to serialize Ralph state (circular reference or invalid data):', err);
      // Keep dirty flag true for retry - don't throw, let caller continue
      return;
    }
    try {
      writeFileSync(tempPath, json, 'utf-8');
      renameSync(tempPath, this.ralphStatePath);
      // Success - clear dirty flag
      this.ralphStateDirty = false;
    } catch (err) {
      console.error('[StateStore] Failed to write Ralph state file:', err);
      // Keep dirty flag true for retry on next save
      // Try to clean up temp file on error
      try {
        if (existsSync(tempPath)) {
          unlinkSync(tempPath);
        }
      } catch (cleanupErr) {
        console.warn('[StateStore] Failed to cleanup temp file during Ralph state save error:', cleanupErr);
      }
      // Don't throw - let caller continue, retry on next save
    }
  }

  /** Returns inner state for a session, or null if not found. */
  getRalphState(sessionId: string): RalphSessionState | null {
    return this.ralphStates.get(sessionId) ?? null;
  }

  /** Sets inner state for a session and triggers a debounced save. */
  setRalphState(sessionId: string, state: RalphSessionState): void {
    this.ralphStates.set(sessionId, state);
    this.saveRalphStates();
  }

  /**
   * Updates inner state for a session (partial merge).
   * Creates initial state if none exists.
   * @returns The updated inner state.
   */
  updateRalphState(sessionId: string, updates: Partial<RalphSessionState>): RalphSessionState {
    let state = this.ralphStates.get(sessionId);
    if (!state) {
      state = createInitialRalphSessionState(sessionId);
    }
    state = { ...state, ...updates, lastUpdated: Date.now() };
    this.ralphStates.set(sessionId, state);
    this.saveRalphStates();
    return state;
  }

  /** Removes inner state for a session and triggers a debounced save. */
  removeRalphState(sessionId: string): void {
    if (this.ralphStates.has(sessionId)) {
      this.ralphStates.delete(sessionId);
      this.saveRalphStates();
    }
  }

  /** Returns a copy of all inner states as a Map. */
  getAllRalphStates(): Map<string, RalphSessionState> {
    return new Map(this.ralphStates);
  }

  /** Flushes all pending saves (main and inner state). Call before shutdown. */
  flushAll(): void {
    // Save both states, catching errors to ensure both are attempted
    let mainError: unknown = null;
    let ralphError: unknown = null;

    try {
      // Shutdown must always attempt the write, even while the circuit breaker is open
      this.saveNow({ force: true });
    } catch (err) {
      mainError = err;
      console.error('[StateStore] Error flushing main state:', err);
    }

    try {
      this.saveRalphStatesNow();
    } catch (err) {
      ralphError = err;
      console.error('[StateStore] Error flushing Ralph state:', err);
    }

    // Log summary if any errors occurred
    if (mainError || ralphError) {
      console.warn('[StateStore] flushAll completed with errors - some state may not be persisted');
    }

    // Shutdown: don't leave a pending breaker retry behind
    this.clearBreakerRetryTimer();
  }
}

// Singleton instance
let storeInstance: StateStore | null = null;

/**
 * Gets or creates the singleton StateStore instance.
 * @param filePath Optional custom file path (only used on first call).
 */
export function getStore(filePath?: string): StateStore {
  if (!storeInstance) {
    storeInstance = new StateStore(filePath);
  }
  return storeInstance;
}
