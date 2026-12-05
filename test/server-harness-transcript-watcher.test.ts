/**
 * WebServer wiring for view-only (codex / pi) transcript watchers.
 *
 * Covers startHarnessTranscriptWatcher (gate, claudeState:false, ids untouched,
 * transcript:ready once, idempotent), its listener triggers (codex harnessSessionIdDiscovered,
 * pi idle, never for Claude), getTranscriptState / getTranscriptPath for view-only sessions,
 * the archive-time transcriptPath fallback in clearSession, and the codex pending-question wiring
 * (SSE broadcast, push only when live, resolve on kill/clear, push body).
 *
 * HOME ISOLATION: a real WebServer is constructed (no start()). HOME, TMUX_TMPDIR, CODEX_HOME
 * and PI_CODING_AGENT_DIR point at temp dirs and TMUX is unset BEFORE any server module is
 * imported (dynamic import), because several modules resolve ~/.codeman paths at import time.
 * The state-store path is asserted to be under the temp HOME before anything else runs.
 * All transcript fixtures are synthetic.
 *
 * Run (system Node v24 — better-sqlite3 ABI): npx vitest run test/server-harness-transcript-watcher.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '../src/session.js';
import type { TranscriptWatcher } from '../src/transcript-watcher.js';
import type { SessionMode } from '../src/types/session.js';

const FIXTURES = join(__dirname, 'fixtures', 'transcripts');
const ENV_KEYS = ['HOME', 'TMUX_TMPDIR', 'TMUX', 'CODEX_HOME', 'PI_CODING_AGENT_DIR'] as const;
const savedEnv: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

interface ServerInternals {
  sessions: Map<string, Session>;
  transcriptWatchers: Map<string, TranscriptWatcher>;
  runSummaryTrackers: Map<string, unknown>;
  store: {
    filePath: string;
    setSession(id: string, state: unknown): void;
    getSession(id: string): { status?: string; transcriptPath?: string } | undefined;
  };
  broadcast(event: string, data: unknown): void;
  startTranscriptWatcher(id: string, path: string): void;
  startHarnessTranscriptWatcher(id: string): string | null;
  acceptHarnessTranscriptPath(id: string, sessionFile: string): void;
  getTranscriptId(id: string): string | undefined;
  _restoreSessionConfig(session: Session, state: unknown): void;
  stopTranscriptWatcher(id: string): void;
  getTranscriptPath(id: string): string | null;
  getTranscriptState(id: string): unknown;
  setupSessionListeners(s: Session): Promise<void>;
  getModelConfig(): Promise<unknown>;
  clearSession(id: string, force: boolean): Promise<unknown>;
  cleanupSession(id: string, killMux?: boolean, reason?: string): Promise<void>;
  sendPushNotifications(event: string, data: Record<string, unknown>): void;
  pushStore: unknown;
}

let tmpRoot = '';
let tmpHome = '';
let tmpTmux = '';
let workDir = '';
let srv: ServerInternals;
let SessionCtor: typeof import('../src/session.js').Session;
let piSessionDirName: (cwd: string) => string;
let clearCodexLocateCache: () => void;
const created: Session[] = [];
let events: Array<{ event: string; sessionId?: string; data?: Record<string, unknown> }> = [];
let realStartTranscriptWatcher: (id: string, path: string) => void;
let claudeWatcherCalls: string[] = [];

const codexId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function writeRollout(id: string): string {
  const dir = join(process.env.CODEX_HOME!, 'sessions', '2026', '01', '01');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  writeFileSync(file, readFileSync(join(FIXTURES, 'codex.jsonl')));
  return realpathSync(file);
}

function writePiSession(id: string): string {
  const dir = join(process.env.PI_CODING_AGENT_DIR!, 'sessions', piSessionDirName(workDir));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  writeFileSync(file, readFileSync(join(FIXTURES, 'pi.jsonl')));
  return realpathSync(file);
}

async function addSession(id: string, mode: SessionMode, opts: { listeners?: boolean } = {}): Promise<Session> {
  const session = new SessionCtor({ id, workingDir: workDir, mode, useMux: false });
  srv.sessions.set(id, session);
  created.push(session);
  if (opts.listeners) await srv.setupSessionListeners(session);
  return session;
}

const readyCount = (sessionId: string) =>
  events.filter((e) => e.event === 'transcript:ready' && e.sessionId === sessionId).length;

beforeAll(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'tv-srv-harness-'));
  tmpHome = join(tmpRoot, 'home');
  mkdirSync(tmpHome);
  tmpTmux = mkdtempSync(join(tmpdir(), 'tv-srv-tmux-'));
  workDir = join(tmpRoot, 'work');
  mkdirSync(workDir);
  process.env.HOME = tmpHome;
  process.env.TMUX_TMPDIR = tmpTmux;
  delete process.env.TMUX;
  process.env.CODEX_HOME = join(tmpRoot, 'codex');
  process.env.PI_CODING_AGENT_DIR = join(tmpRoot, 'pi-agent');
  // os.homedir() follows $HOME only on a process main thread (vitest forks pool).
  if (homedir() !== tmpHome) throw new Error(`HOME isolation failed: homedir() is ${homedir()}`);

  const { WebServer } = await import('../src/web/server.js');
  ({ Session: SessionCtor } = await import('../src/session.js'));
  ({ piSessionDirName } = await import('../src/harnesses/transcripts/pi.js'));
  ({ clearCodexLocateCache } = await import('../src/harnesses/transcripts/codex.js'));

  srv = new WebServer(0, false, true) as unknown as ServerInternals;
  if (!srv.store.filePath.startsWith(tmpHome + '/')) throw new Error(`state store not isolated: ${srv.store.filePath}`);

  srv.broadcast = (event: string, data: unknown) => {
    const d = data as Record<string, unknown> | undefined;
    events.push({ event, sessionId: d?.sessionId as string | undefined, data: d });
  };
  realStartTranscriptWatcher = (Object.getPrototypeOf(srv) as ServerInternals).startTranscriptWatcher.bind(srv);
  // The Claude watcher must never be reached from these paths; record instead of scanning ~/.claude.
  srv.startTranscriptWatcher = (id: string) => {
    claudeWatcherCalls.push(id);
  };
}, 60_000);

afterAll(async () => {
  if (srv) for (const id of [...srv.transcriptWatchers.keys()]) srv.stopTranscriptWatcher(id);
  for (const s of created) {
    try {
      await s.stop(false);
    } catch {
      // already stopped by clearSession
    }
  }
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const d of [tmpRoot, tmpTmux]) if (d) rmSync(d, { recursive: true, force: true });
}, 30_000);

beforeEach(() => {
  clearCodexLocateCache();
  events = [];
  claudeWatcherCalls = [];
});

describe('test isolation', () => {
  it('the server state store lives under the temp HOME', () => {
    expect(srv.store.filePath).toBe(join(tmpHome, '.codeman', 'state.json'));
    if (savedEnv.HOME) expect(srv.store.filePath.startsWith(savedEnv.HOME + '/')).toBe(false);
  });
});

describe('startHarnessTranscriptWatcher', () => {
  it('returns null and creates no watcher for claude and shell sessions', async () => {
    for (const mode of ['claude', 'shell'] as const) {
      const s = await addSession(`sess-${mode}-nowatch`, mode);
      expect(srv.startHarnessTranscriptWatcher(s.id)).toBeNull();
      expect(srv.transcriptWatchers.has(s.id)).toBe(false);
    }
    expect(events).toEqual([]);
  });

  it('returns null for codex before discovery and before the rollout file exists', async () => {
    const s = await addSession('sess-codex-early', 'codex');
    expect(srv.startHarnessTranscriptWatcher(s.id)).toBeNull();
    s.harnessSessionId = codexId(1); // discovered id, but no rollout on disk
    expect(srv.startHarnessTranscriptWatcher(s.id)).toBeNull();
    expect(srv.transcriptWatchers.has(s.id)).toBe(false);
    expect(readyCount(s.id)).toBe(0);
  });

  for (const mode of ['codex', 'pi'] as const) {
    it(`${mode}: attaches one view-only watcher, leaves ids untouched, broadcasts transcript:ready once`, async () => {
      const id = mode === 'codex' ? 'sess-codex-attach' : '00000000-0000-4000-8000-000000000021';
      const s = await addSession(id, mode);
      let file: string;
      if (mode === 'codex') {
        s.harnessSessionId = codexId(2);
        file = writeRollout(codexId(2));
      } else {
        file = writePiSession(id);
      }
      const before = { claudeResumeId: s.claudeResumeId, harnessSessionId: s.harnessSessionId };

      expect(srv.startHarnessTranscriptWatcher(id)).toBe(file);
      const watcher = srv.transcriptWatchers.get(id)!;
      expect(watcher.claudeState).toBe(false);
      expect(watcher.transcriptPath).toBe(file);

      // Repeat call: same watcher, same path, no second ready.
      expect(srv.startHarnessTranscriptWatcher(id)).toBe(file);
      expect(srv.transcriptWatchers.get(id)).toBe(watcher);
      expect(readyCount(id)).toBe(1);

      expect({ claudeResumeId: s.claudeResumeId, harnessSessionId: s.harnessSessionId }).toEqual(before);
      expect(claudeWatcherCalls).toEqual([]);
    });
  }

  it('getTranscriptState is null for a view-only watcher; getTranscriptPath resolves through the adapter', async () => {
    const codex = await addSession('sess-codex-state', 'codex');
    codex.harnessSessionId = codexId(3);
    const codexFile = writeRollout(codexId(3));
    const piId = '00000000-0000-4000-8000-000000000031';
    await addSession(piId, 'pi');
    const piFile = writePiSession(piId);

    // Resolved before any watcher exists, so this is the adapter's locate, not a watcher path.
    expect(srv.getTranscriptPath(codex.id)).toBe(codexFile);
    expect(srv.getTranscriptPath(piId)).toBe(piFile);

    expect(srv.startHarnessTranscriptWatcher(codex.id)).toBe(codexFile);
    expect(srv.transcriptWatchers.has(codex.id)).toBe(true);
    expect(srv.getTranscriptState(codex.id)).toBeNull();
  });
});

describe('listener triggers', () => {
  it('harnessSessionIdDiscovered on a codex session attaches the view-only watcher', async () => {
    const s = await addSession('sess-codex-discovered', 'codex', { listeners: true });
    const file = writeRollout(codexId(4));
    expect(srv.transcriptWatchers.has(s.id)).toBe(false);

    s.recordHarnessSessionId(codexId(4));

    const watcher = srv.transcriptWatchers.get(s.id);
    expect(watcher?.claudeState).toBe(false);
    expect(watcher?.transcriptPath).toBe(file);
    expect(readyCount(s.id)).toBe(1);
    expect(claudeWatcherCalls).toEqual([]);
  });

  it('idle on a pi session attaches the view-only watcher', async () => {
    const id = '00000000-0000-4000-8000-000000000041';
    const s = await addSession(id, 'pi', { listeners: true });
    const file = writePiSession(id);

    s.emit('idle');

    const watcher = srv.transcriptWatchers.get(id);
    expect(watcher?.claudeState).toBe(false);
    expect(watcher?.transcriptPath).toBe(file);
    expect(readyCount(id)).toBe(1);
  });

  it('idle on a claude session creates no watcher', async () => {
    const s = await addSession('sess-claude-idle', 'claude', { listeners: true });

    s.emit('idle');

    expect(srv.transcriptWatchers.has(s.id)).toBe(false);
    expect(readyCount(s.id)).toBe(0);
    expect(claudeWatcherCalls).toEqual([]);
  });
});

describe('idle reason', () => {
  function fakeTracker() {
    return { recordIdle: vi.fn(), recordWorking: vi.fn(), recordTokens: vi.fn() };
  }

  it('an argument-free idle is a completion: broadcasts, records idle, runs auto-compact-continue', async () => {
    const s = await addSession('sess-idle-legacy', 'claude', { listeners: true });
    const tracker = fakeTracker();
    srv.runSummaryTrackers.set(s.id, tracker);
    s.setAutoCompactAndContinue(true);
    const onIdle = vi.spyOn(s.compactContinue, 'onIdle').mockResolvedValue(undefined as never);

    s.emit('idle');

    expect(events.filter((e) => e.event === 'session:idle')).toHaveLength(1);
    expect(tracker.recordIdle).toHaveBeenCalledTimes(1);
    expect(tracker.recordTokens).toHaveBeenCalledTimes(1);
    expect(onIdle).toHaveBeenCalledTimes(1);
    s.setAutoCompactAndContinue(false);
  });

  it('a completed idle behaves like the legacy idle', async () => {
    const s = await addSession('sess-idle-completed', 'claude', { listeners: true });
    const tracker = fakeTracker();
    srv.runSummaryTrackers.set(s.id, tracker);
    s.setAutoCompactAndContinue(true);
    const onIdle = vi.spyOn(s.compactContinue, 'onIdle').mockResolvedValue(undefined as never);

    s.emit('idle', { reason: 'completed' });

    expect(tracker.recordIdle).toHaveBeenCalledTimes(1);
    expect(onIdle).toHaveBeenCalledTimes(1);
    s.setAutoCompactAndContinue(false);
  });

  it('a stale idle broadcasts session:idle but never records idle or runs auto-compact-continue', async () => {
    const s = await addSession('sess-idle-stale', 'claude', { listeners: true });
    const tracker = fakeTracker();
    srv.runSummaryTrackers.set(s.id, tracker);
    s.setAutoCompactAndContinue(true);
    const onIdle = vi.spyOn(s.compactContinue, 'onIdle').mockResolvedValue(undefined as never);

    s.emit('idle', { reason: 'stale' });

    expect(events.filter((e) => e.event === 'session:idle')).toHaveLength(1);
    expect(tracker.recordIdle).not.toHaveBeenCalled();
    expect(tracker.recordTokens).toHaveBeenCalledTimes(1);
    expect(onIdle).not.toHaveBeenCalled();
    s.setAutoCompactAndContinue(false);
  });
});

describe('auto-compact-and-continue is Claude-only', () => {
  for (const mode of ['codex', 'pi'] as const) {
    it(`a ${mode} session with the flag forced on never calls onIdle on a completed idle`, async () => {
      const s = await addSession(`sess-acc-${mode}`, mode, { listeners: true });
      s.setAutoCompactAndContinue(true);
      const onIdle = vi.spyOn(s.compactContinue, 'onIdle').mockResolvedValue(undefined as never);

      s.emit('idle', { reason: 'completed' });
      s.emit('idle');

      expect(events.filter((e) => e.event === 'session:idle' && e.data?.id === s.id)).toHaveLength(2);
      expect(onIdle).not.toHaveBeenCalled();
      s.setAutoCompactAndContinue(false);
    });
  }
});

describe('archive-time transcriptPath fallback', () => {
  for (const mode of ['codex', 'pi'] as const) {
    it(`clearSession persists the adapter-located path for a ${mode} session that never had a watcher`, async () => {
      const id = mode === 'codex' ? 'sess-codex-archive' : '00000000-0000-4000-8000-000000000051';
      const s = await addSession(id, mode);
      let file: string;
      if (mode === 'codex') {
        s.harnessSessionId = codexId(5);
        file = writeRollout(codexId(5));
      } else {
        file = writePiSession(id);
      }
      srv.store.setSession(id, s.toState());
      expect(srv.transcriptWatchers.has(id)).toBe(false);

      // The archived state is persisted (step 9) before the child session is built (step 10).
      // Abort at step 10 so no child harness process is ever spawned by this test.
      srv.getModelConfig = async () => {
        throw new Error('stop-before-child-spawn');
      };
      try {
        await expect(srv.clearSession(id, true)).rejects.toThrow('stop-before-child-spawn');
      } finally {
        delete (srv as unknown as Record<string, unknown>).getModelConfig;
      }

      const archived = srv.store.getSession(id);
      expect(archived?.status).toBe('archived');
      expect(archived?.transcriptPath).toBe(file);
    });
  }
});

describe('clearSession always kills the mux session', () => {
  // Regression: clearSession passed `force` positionally as Session.stop()'s `killMux`, so a
  // normal Clear (force=false) only detached and leaked the codeman-<id> tmux session + harness.
  for (const force of [false, true]) {
    it(`calls stop(killMux=true) with immediate=${force} for force=${force}`, async () => {
      const id = `sess-clear-kills-mux-${force}`;
      const s = await addSession(id, 'pi');
      srv.store.setSession(id, s.toState());
      const stop = vi.spyOn(s, 'stop').mockResolvedValue(undefined);

      srv.getModelConfig = async () => {
        throw new Error('stop-before-child-spawn');
      };
      try {
        await expect(srv.clearSession(id, force)).rejects.toThrow('stop-before-child-spawn');
      } finally {
        delete (srv as unknown as Record<string, unknown>).getModelConfig;
      }

      expect(stop).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledWith(true, { immediate: force });
      expect(srv.store.getSession(id)?.status).toBe('archived');
    });
  }
});

describe('pi authoritative transcript path (acceptHarnessTranscriptPath)', () => {
  const waitFor = async (cond: () => boolean, ms = 5000) => {
    for (let t = 0; t < ms && !cond(); t += 25) await new Promise((r) => setTimeout(r, 25));
  };
  const piDir = () => join(process.env.PI_CODING_AGENT_DIR!, 'sessions', piSessionDirName(workDir));
  const blocksFor = (id: string) => events.filter((e) => e.event === 'transcript:block' && e.sessionId === id);

  it('a first sessionFile for a missing file starts a polling watcher, persists the path, then streams from 0', async () => {
    const id = '00000000-0000-4000-8000-000000000061';
    const s = await addSession(id, 'pi');
    mkdirSync(piDir(), { recursive: true });
    const file = join(realpathSync(piDir()), `2026-01-01T00-00-00-000Z_${id}.jsonl`);

    srv.acceptHarnessTranscriptPath(id, file);

    const watcher = srv.transcriptWatchers.get(id)!;
    expect(watcher).toBeDefined();
    expect(watcher.claudeState).toBe(false);
    expect(watcher.transcriptPath).toBe(file);
    expect(s.harnessTranscriptPath).toBe(file);
    expect(s.toState().harnessTranscriptPath).toBe(file);
    expect(readyCount(id)).toBe(1);
    expect(events.find((e) => e.event === 'transcript:ready' && e.sessionId === id)?.data?.transcriptId).toBe(
      watcher.transcriptId
    );
    expect(srv.getTranscriptId(id)).toBe(watcher.transcriptId);

    writeFileSync(file, readFileSync(join(FIXTURES, 'pi.jsonl')));
    await waitFor(() => blocksFor(id).length >= 6);
    expect(blocksFor(id)).toHaveLength(6);
    for (const e of blocksFor(id)) expect(e.data?.transcriptId).toBe(watcher.transcriptId);

    // The same path again changes nothing.
    events = [];
    srv.acceptHarnessTranscriptPath(id, file);
    expect(srv.transcriptWatchers.get(id)).toBe(watcher);
    expect(events).toEqual([]);
  });

  it('a changed sessionFile (pi /new) retargets from offset 0 with a new transcriptId', async () => {
    const id = '00000000-0000-4000-8000-000000000062';
    const s = await addSession(id, 'pi');
    mkdirSync(piDir(), { recursive: true });
    const first = join(realpathSync(piDir()), `2026-01-01T00-00-00-000Z_${id}.jsonl`);
    const second = join(realpathSync(piDir()), `2026-01-02T00-00-00-000Z_other.jsonl`);
    writeFileSync(first, readFileSync(join(FIXTURES, 'pi.jsonl')));
    writeFileSync(second, readFileSync(join(FIXTURES, 'pi.jsonl')));

    srv.acceptHarnessTranscriptPath(id, first);
    await waitFor(() => blocksFor(id).length >= 6);
    const watcher = srv.transcriptWatchers.get(id)!;
    const firstId = watcher.transcriptId;
    events = [];

    srv.acceptHarnessTranscriptPath(id, second);

    expect(srv.transcriptWatchers.get(id)).toBe(watcher);
    expect(watcher.transcriptPath).toBe(second);
    expect(watcher.transcriptId).not.toBe(firstId);
    expect(s.harnessTranscriptPath).toBe(second);
    const clears = events.filter((e) => e.event === 'transcript:clear' && e.sessionId === id);
    expect(clears).toHaveLength(1);
    expect(clears[0].data?.transcriptId).toBe(watcher.transcriptId);
    expect(readyCount(id)).toBe(0);
    // The file already existed: fromOffset 0 replays all of it.
    await waitFor(() => blocksFor(id).length >= 6);
    expect(blocksFor(id)).toHaveLength(6);
    for (const e of blocksFor(id)) expect(e.data?.transcriptId).toBe(watcher.transcriptId);
  });

  it('ignores a path outside the pi sessions root, a missing parent, and non-hook harnesses', async () => {
    const id = '00000000-0000-4000-8000-000000000063';
    const s = await addSession(id, 'pi');
    srv.acceptHarnessTranscriptPath(id, join(workDir, 'evil.jsonl'));
    srv.acceptHarnessTranscriptPath(id, join(piDir(), '..', '..', '..', 'escape.jsonl'));
    srv.acceptHarnessTranscriptPath(id, join(process.env.PI_CODING_AGENT_DIR!, 'sessions', '--missing--', 'a.jsonl'));
    expect(srv.transcriptWatchers.has(id)).toBe(false);
    expect(s.harnessTranscriptPath).toBeUndefined();

    const codex = await addSession('sess-codex-accept', 'codex');
    mkdirSync(piDir(), { recursive: true });
    srv.acceptHarnessTranscriptPath(codex.id, join(piDir(), 'x.jsonl'));
    expect(srv.transcriptWatchers.has(codex.id)).toBe(false);
    expect(codex.harnessTranscriptPath).toBeUndefined();
    expect(events).toEqual([]);
  });

  it('startHarnessTranscriptWatcher prefers the accepted path over locate() for pi', async () => {
    const id = '00000000-0000-4000-8000-000000000064';
    const s = await addSession(id, 'pi');
    writePiSession(id); // what locate() would find
    const accepted = join(realpathSync(piDir()), 'accepted.jsonl');
    s.harnessTranscriptPath = accepted;
    expect(srv.startHarnessTranscriptWatcher(id)).toBe(accepted);
    expect(srv.transcriptWatchers.get(id)?.transcriptPath).toBe(accepted);
  });

  it('getTranscriptId is undefined without a watcher', async () => {
    const s = await addSession('sess-no-watcher-id', 'pi');
    expect(srv.getTranscriptId(s.id)).toBeUndefined();
  });

  it('the Claude watcher includes transcriptId in block, clear and ready broadcasts', async () => {
    const s = await addSession('sess-claude-tid', 'claude');
    const file = join(tmpRoot, 'claude-tid.jsonl');
    writeFileSync(file, '');
    realStartTranscriptWatcher(s.id, file);
    const watcher = srv.transcriptWatchers.get(s.id)!;
    const ready = events.filter((e) => e.event === 'transcript:ready' && e.sessionId === s.id);
    expect(ready).toHaveLength(1);
    expect(ready[0].data?.transcriptId).toBe(watcher.transcriptId);
    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(
      file,
      JSON.stringify({ type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'hi' } }) +
        '\n'
    );
    await waitFor(() => blocksFor(s.id).length >= 1);
    expect(blocksFor(s.id)[0].data?.transcriptId).toBe(watcher.transcriptId);
    const clears = events.filter((e) => e.event === 'transcript:clear' && e.sessionId === s.id);
    for (const c of clears) expect(c.data?.transcriptId).toBe(watcher.transcriptId);
    srv.stopTranscriptWatcher(s.id);
  });

  it('_restoreSessionConfig restores harnessTranscriptPath', async () => {
    const s = await addSession('sess-restore-htp', 'pi');
    const saved = { ...s.toState(), harnessTranscriptPath: '/restored/path.jsonl' };
    srv._restoreSessionConfig(s, saved);
    expect(s.harnessTranscriptPath).toBe('/restored/path.jsonl');
  });
});

describe('codex pending question wiring', () => {
  const Q = [{ question: 'Who should it serve?', options: [{ label: 'Me' }, { label: 'You' }] }];
  const asked = (id: string) => events.filter((e) => e.event === 'transcript:ask_user_question' && e.sessionId === id);
  const resolved = (id: string) =>
    events.filter((e) => e.event === 'transcript:ask_user_question_resolved' && e.sessionId === id);
  const setPending = (s: Session, toolUseId: string) => {
    (s as unknown as { _pendingQuestion: unknown })._pendingQuestion = { toolUseId, questions: Q, raisedAt: 0 };
  };

  it('a live pendingQuestion broadcasts TranscriptAskUserQuestion and sends a push', async () => {
    const s = await addSession('sess-q-live', 'codex', { listeners: true });
    const push = vi.spyOn(srv, 'sendPushNotifications').mockImplementation(() => {});
    try {
      s.emit('pendingQuestion', { toolUseId: 'call_1', questions: Q, replay: false });

      expect(asked(s.id)).toHaveLength(1);
      expect(asked(s.id)[0].data).toMatchObject({
        sessionId: s.id,
        toolUseId: 'call_1',
        questions: Q,
        harness: 'codex',
        replay: false,
      });
      expect(push).toHaveBeenCalledTimes(1);
      expect(push).toHaveBeenCalledWith('transcript:ask_user_question', {
        sessionId: s.id,
        sessionName: s.name,
        questions: Q,
      });
    } finally {
      push.mockRestore();
    }
  });

  it('a replayed pendingQuestion broadcasts with replay:true but sends no push', async () => {
    const s = await addSession('sess-q-replay', 'codex', { listeners: true });
    const push = vi.spyOn(srv, 'sendPushNotifications').mockImplementation(() => {});
    try {
      s.emit('pendingQuestion', { toolUseId: 'call_1', questions: Q, replay: true });

      expect(asked(s.id)).toHaveLength(1);
      expect(asked(s.id)[0].data?.replay).toBe(true);
      expect(push).not.toHaveBeenCalled();
    } finally {
      push.mockRestore();
    }
  });

  it('pendingQuestionResolved broadcasts TranscriptAskUserQuestionResolved with the toolUseId', async () => {
    const s = await addSession('sess-q-resolved', 'codex', { listeners: true });

    s.emit('pendingQuestionResolved', { toolUseId: 'call_1' });

    expect(resolved(s.id)).toHaveLength(1);
    expect(resolved(s.id)[0].data).toMatchObject({ sessionId: s.id, toolUseId: 'call_1' });
  });

  it('killing a session with a pending question broadcasts Resolved once and removes the listeners', async () => {
    const s = await addSession('sess-q-kill', 'codex', { listeners: true });
    setPending(s, 'call_kill');

    // killMux=false: no subagent kill, no mux kill, state kept.
    await srv.cleanupSession(s.id, false, 'test');

    expect(resolved(s.id)).toHaveLength(1);
    expect(resolved(s.id)[0].data?.toolUseId).toBe('call_kill');

    events = [];
    s.emit('pendingQuestion', { toolUseId: 'call_late', questions: Q, replay: false });
    s.emit('pendingQuestionResolved', { toolUseId: 'call_late' });
    expect(asked(s.id)).toEqual([]);
    expect(resolved(s.id)).toEqual([]);
  });

  it('killing a session without a pending question broadcasts no Resolved', async () => {
    const s = await addSession('sess-q-kill-none', 'codex', { listeners: true });

    await srv.cleanupSession(s.id, false, 'test');

    expect(resolved(s.id)).toEqual([]);
  });

  it('clearing a session with a pending question broadcasts Resolved once', async () => {
    const s = await addSession('sess-q-clear', 'codex', { listeners: true });
    setPending(s, 'call_clear');
    srv.store.setSession(s.id, s.toState());
    // Abort at the child-session step so no harness process is spawned.
    srv.getModelConfig = async () => {
      throw new Error('stop-before-child-spawn');
    };
    try {
      await expect(srv.clearSession(s.id, true)).rejects.toThrow('stop-before-child-spawn');
    } finally {
      delete (srv as unknown as Record<string, unknown>).getModelConfig;
    }

    expect(resolved(s.id)).toHaveLength(1);
    expect(resolved(s.id)[0].data?.toolUseId).toBe('call_clear');
  });

  it('the push for a question is titled "Question Asked" with the first question clipped to 200 chars', async () => {
    const webpush = (await import('web-push')).default;
    const send = vi.spyOn(webpush, 'sendNotification').mockResolvedValue(undefined as never);
    const vapid = vi.spyOn(webpush, 'setVapidDetails').mockImplementation(() => {});
    const realStore = srv.pushStore;
    srv.pushStore = {
      getAll: () => [{ endpoint: 'https://push.invalid/1', keys: { p256dh: 'k', auth: 'a' }, pushPreferences: {} }],
      getVapidKeys: () => ({ publicKey: 'pub', privateKey: 'priv' }),
      removeByEndpoint: () => {},
    };
    try {
      const long = 'q'.repeat(300);
      srv.sendPushNotifications('transcript:ask_user_question', {
        sessionId: 'sess-q-push',
        sessionName: 'Codex',
        questions: [
          { question: long, options: [] },
          { question: 'second', options: [] },
        ],
      });

      expect(send).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(send.mock.calls[0][1] as string);
      expect(payload.title).toBe('Question Asked');
      expect(payload.urgency).toBe('critical');
      expect(payload.body).toBe(`[Codex] ${'q'.repeat(200)}`);
      expect(payload.sessionId).toBe('sess-q-push');
    } finally {
      srv.pushStore = realStore;
      send.mockRestore();
      vapid.mockRestore();
    }
  });
});
