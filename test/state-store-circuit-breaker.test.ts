/**
 * @fileoverview StateStore save circuit breaker: opens after repeated failures,
 * half-opens after a cooldown (exponential backoff), closes on success, and
 * flush()/flushAll() always attempt the write even while open.
 *
 * Write failures are injected without mocks by making `<state>.tmp` a directory
 * (writeFile/writeFileSync then fail with EISDIR); removing it "heals" the disk.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync, readFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  StateStore,
  MAX_CONSECUTIVE_FAILURES,
  CIRCUIT_BREAKER_BASE_COOLDOWN_MS,
  CIRCUIT_BREAKER_MAX_COOLDOWN_MS,
} from '../src/state-store.js';

describe('StateStore circuit breaker', () => {
  let testDir: string;
  let filePath: string;
  let tmpPath: string;

  const breakDisk = () => mkdirSync(tmpPath, { recursive: true });
  const healDisk = () => rmSync(tmpPath, { recursive: true, force: true });

  /** Mark state dirty (setConfig-like mutation) without waiting for the debounce. */
  const mutate = (store: StateStore, value: number) => {
    store.getState().config.maxConcurrentSessions = value;
    store.save();
  };

  /** Wait for a timer-triggered saveNowAsync() (real fs I/O, not a fake timer) to finish. */
  const settle = async (store: StateStore) => {
    const inFlight = () => (store as unknown as { _saveInFlight: Promise<void> | null })._saveInFlight;
    while (inFlight()) await inFlight();
  };

  const readSaved = () => JSON.parse(readFileSync(filePath, 'utf-8'));

  /** Drive the store into the open state via the async (debounced) path. */
  const openBreaker = async (store: StateStore) => {
    for (let i = 0; i < MAX_CONSECUTIVE_FAILURES; i++) {
      mutate(store, 100 + i);
      await store.saveNowAsync();
    }
  };

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'codeman-breaker-'));
    filePath = join(testDir, 'state.json');
    tmpPath = filePath + '.tmp';
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(testDir, { recursive: true, force: true });
  });

  it('opens after MAX_CONSECUTIVE_FAILURES and logs the real error on every failure', async () => {
    const store = new StateStore(filePath);
    breakDisk();
    await openBreaker(store);

    const health = store.getSaveHealth();
    expect(health.circuitBreakerOpen).toBe(true);
    expect(health.consecutiveFailures).toBe(MAX_CONSECUTIVE_FAILURES);
    expect(health.lastError).toMatch(/EISDIR|illegal operation on a directory/i);

    const writeErrors = vi
      .mocked(console.error)
      .mock.calls.filter((c) => String(c[0]).includes('Failed to write state file'));
    expect(writeErrors).toHaveLength(MAX_CONSECUTIVE_FAILURES);
    for (const call of writeErrors) expect(call[1]).toBeInstanceOf(Error);
  });

  it('skips saves during the cooldown and warns only once per window', async () => {
    const store = new StateStore(filePath);
    breakDisk();
    await openBreaker(store);
    healDisk();

    vi.mocked(console.warn).mockClear();
    for (let i = 0; i < 5; i++) {
      mutate(store, 200 + i);
      await store.saveNowAsync();
      store.saveNow();
    }
    // Disk is healthy, but the breaker is cooling down: nothing written
    expect(existsSync(filePath)).toBe(false);
    const skipWarns = vi
      .mocked(console.warn)
      .mock.calls.filter((c) => String(c[0]).includes('Circuit breaker open - skipping'));
    expect(skipWarns).toHaveLength(1);
    expect(String(skipWarns[0][0])).toMatch(/last error/);
  });

  it('retries after the cooldown (half-open) and closes on success, without further save() calls', async () => {
    const store = new StateStore(filePath);
    breakDisk();
    await openBreaker(store);
    healDisk();

    // No new save() call: the unref'd retry timer must write the pending dirty state
    await vi.advanceTimersByTimeAsync(CIRCUIT_BREAKER_BASE_COOLDOWN_MS + 10);
    await settle(store);

    expect(existsSync(filePath)).toBe(true);
    expect(readSaved().config.maxConcurrentSessions).toBe(100 + MAX_CONSECUTIVE_FAILURES - 1);
    expect(store.getSaveHealth()).toMatchObject({ circuitBreakerOpen: false, consecutiveFailures: 0, lastError: null });
  });

  it('a failed half-open probe doubles the cooldown, capped at the max', async () => {
    const store = new StateStore(filePath);
    breakDisk();
    await openBreaker(store);

    let expected = CIRCUIT_BREAKER_BASE_COOLDOWN_MS;
    for (let i = 0; i < 6; i++) {
      const before = store.getSaveHealth().nextRetryAt!;
      expect(before - Date.now()).toBe(expected);
      // Retry timer fires the probe, which fails again
      await vi.advanceTimersByTimeAsync(expected);
      await settle(store);
      expect(store.getSaveHealth().circuitBreakerOpen).toBe(true);
      expected = Math.min(expected * 2, CIRCUIT_BREAKER_MAX_COOLDOWN_MS);
    }
    expect(store.getSaveHealth().nextRetryAt! - Date.now()).toBe(CIRCUIT_BREAKER_MAX_COOLDOWN_MS);
  });

  it('flush() and flushAll() write even while the breaker is open and cooling down', async () => {
    const store = new StateStore(filePath);
    breakDisk();
    await openBreaker(store);
    healDisk();

    mutate(store, 321);
    store.flush();
    expect(readSaved().config.maxConcurrentSessions).toBe(321);
    expect(store.getSaveHealth().circuitBreakerOpen).toBe(false);

    // Re-open and check flushAll (shutdown path) as well
    breakDisk();
    await openBreaker(store);
    healDisk();
    mutate(store, 654);
    store.flushAll();
    expect(readSaved().config.maxConcurrentSessions).toBe(654);
    expect(store.getSaveHealth().circuitBreakerOpen).toBe(false);
  });

  it('flushAll() clears a pending retry timer so shutdown is not held', async () => {
    const store = new StateStore(filePath);
    breakDisk();
    await openBreaker(store);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    store.flushAll(); // still failing: forced write fails, but no timer is left behind
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resetCircuitBreaker() closes the breaker and clears the retry timer', async () => {
    const store = new StateStore(filePath);
    breakDisk();
    await openBreaker(store);
    healDisk();

    store.resetCircuitBreaker();
    expect(store.getSaveHealth().circuitBreakerOpen).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    mutate(store, 777);
    await store.saveNowAsync();
    expect(readSaved().config.maxConcurrentSessions).toBe(777);
  });
});
