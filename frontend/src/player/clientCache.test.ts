import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKUP_LEG_WATCHDOG_MS,
  LEG_LATCH_MS,
  SERVER_LEG_WATCHDOG_MS,
  clearLegLatch,
  isBackupStreamUrl,
  isLegLatched,
  recordLegFailure,
  resetLegLatches,
  uploadFetchedAudioToCache,
  watchdogMsForSource,
} from './clientCache';

const BACKUP = 'https://yt.chocolatemoo53.com/latest_version?id=abc123XYZ_-&itag=140&local=true';
const PRIMARY = 'https://carmen-api.onrender.com/stream?vidId=abc123XYZ_-';
const EU = 'https://carmen-api-eu.onrender.com/stream?vidId=abc123XYZ_-';

describe('leg latch', () => {
  beforeEach(() => resetLegLatches());

  it('latches a failed server leg and expires it', () => {
    recordLegFailure(EU, 1_000);
    expect(isLegLatched(EU, 2_000)).toBe(true);
    expect(isLegLatched(PRIMARY, 2_000)).toBe(false);
    expect(isLegLatched(EU, 1_000 + LEG_LATCH_MS + 1)).toBe(false);
  });

  it('clears the latch when the leg plays again', () => {
    recordLegFailure(EU, 1_000);
    clearLegLatch(EU);
    expect(isLegLatched(EU, 2_000)).toBe(false);
  });

  it('gives server legs a short watchdog and the backup a longer one', () => {
    expect(watchdogMsForSource(PRIMARY)).toBe(SERVER_LEG_WATCHDOG_MS);
    expect(watchdogMsForSource(EU)).toBe(SERVER_LEG_WATCHDOG_MS);
    expect(watchdogMsForSource(BACKUP)).toBe(BACKUP_LEG_WATCHDOG_MS);
    expect(SERVER_LEG_WATCHDOG_MS).toBeLessThan(BACKUP_LEG_WATCHDOG_MS);
  });

  it('recognises the backup leg', () => {
    expect(isBackupStreamUrl(BACKUP)).toBe(true);
    expect(isBackupStreamUrl(PRIMARY)).toBe(false);
  });
});

describe('uploadFetchedAudioToCache', () => {
  it('uploads backup bytes with the issued token', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('/stream/cache-token')) {
        return new Response(JSON.stringify({ cached: false, grant: 'tok123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === BACKUP) {
        return new Response(new Blob([new Uint8Array(60 * 1024)], { type: 'audio/mp4' }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ stored: true }), { status: 200 });
    });
    const result = await uploadFetchedAudioToCache('abc123XYZ_-', BACKUP, fetchFn as never);
    expect(result).toBe('stored');
    const upload = calls.find((call) => call.url.includes('/stream/cache-upload'));
    expect(upload?.init?.method).toBe('POST');
    expect((upload?.init?.headers as Record<string, string>)['X-Carmen-Upload-Token']).toBe(
      'tok123',
    );
  });

  it('skips when the server already has the song', async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify({ cached: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    const result = await uploadFetchedAudioToCache('def456XYZ_-', BACKUP, fetchFn as never);
    expect(result).toBe('already-cached');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('never uploads a non-backup source', async () => {
    const fetchFn = vi.fn();
    const result = await uploadFetchedAudioToCache('ghi789XYZ_-', PRIMARY, fetchFn as never);
    expect(result).toBe('skipped');
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
