/**
 * Client-side Telegram caching + per-server fail-fast latch.
 *
 * Every datacenter IP Carmen owns is bot-checked by YouTube and the
 * Invidious companion 403s datacenter IPs (proven live 2026-12-13), so
 * the only leg that can fetch an uncached song is the listener's own
 * phone — the Backup leg. When that leg actually plays, the client
 * fetches the same bytes once more and uploads them to the Carmen
 * server, which stores them in its disk cache and mirrors them to
 * Telegram. The next play is then a cache hit instead of another
 * datacenter dead-end. Playback is never limited to cached songs;
 * this only fills the cache behind a successful play. Everything here
 * is best-effort: a failed upload changes nothing the listener hears.
 *
 * The latch is the other half: a Carmen server leg that just failed
 * (error or stall watchdog) is skipped for ten minutes, so a regional
 * server still running old code — the 51s hang — costs one short
 * watchdog once, not on every song.
 */

import { apiBase } from '../api';

/** How long a failed Carmen server leg stays skipped. */
export const LEG_LATCH_MS = 10 * 60 * 1000;

/** Stall budget for a Carmen server leg: cache hits answer in 1–3s. */
export const SERVER_LEG_WATCHDOG_MS = 6_000;

/** Stall budget for the Backup leg (instance extraction is slower). */
export const BACKUP_LEG_WATCHDOG_MS = 12_000;

const latchedUntil = new Map<string, number>();

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** The direct Invidious backup leg (phone IP, no Carmen server). */
export function isBackupStreamUrl(url: string): boolean {
  return hostOf(url).endsWith('chocolatemoo53.com');
}

/** A Carmen server `/stream` leg (primary, regional, or custom). */
export function isServerStreamUrl(url: string): boolean {
  return !isBackupStreamUrl(url) && url.includes('/stream?');
}

/** Stall watchdog budget for one source URL. */
export function watchdogMsForSource(url: string): number {
  return isServerStreamUrl(url) ? SERVER_LEG_WATCHDOG_MS : BACKUP_LEG_WATCHDOG_MS;
}

/** Remember that this leg just failed; skip it for a while. */
export function recordLegFailure(url: string, now: number = Date.now()): void {
  const host = hostOf(url);
  if (host) latchedUntil.set(host, now + LEG_LATCH_MS);
}

/** Whether this leg is currently latched (recently failed). */
export function isLegLatched(url: string, now: number = Date.now()): boolean {
  const until = latchedUntil.get(hostOf(url));
  return until !== undefined && until > now;
}

/** A leg that plays again earns its place back immediately. */
export function clearLegLatch(url: string): void {
  latchedUntil.delete(hostOf(url));
}

/** Test hook: forget every latch. */
export function resetLegLatches(): void {
  latchedUntil.clear();
}

const uploading = new Set<string>();
const uploaded = new Set<string>();

type FetchFn = typeof fetch;

/**
 * Upload the audio the Backup leg fetched so the server can cache it
 * (disk + Telegram). Deduped per song per session; never throws.
 * Returns what happened, for tests and logging.
 */
export async function uploadFetchedAudioToCache(
  videoId: string,
  sourceUrl: string,
  fetchFn: FetchFn = fetch,
): Promise<'stored' | 'already-cached' | 'skipped' | 'failed'> {
  if (!videoId || !isBackupStreamUrl(sourceUrl)) return 'skipped';
  if (uploading.has(videoId) || uploaded.has(videoId)) return 'skipped';
  uploading.add(videoId);
  try {
    const base = apiBase();
    const tokenResponse = await fetchFn(
      `${base}/stream/cache-token?vidId=${encodeURIComponent(videoId)}`,
    );
    if (!tokenResponse.ok) return 'failed';
    const grant = (await tokenResponse.json().catch(() => null)) as {
      cached?: boolean;
      grant?: string;
    } | null;
    if (!grant) return 'failed';
    if (grant.cached) {
      uploaded.add(videoId);
      return 'already-cached';
    }
    if (!grant.grant) return 'failed';

    // The same URL the <audio> element is playing, fetched as bytes.
    // Cross-origin read needs the instance's CORS headers; if it ever
    // stops sending them this fails quietly and playback is unaffected.
    const audioResponse = await fetchFn(sourceUrl);
    if (!audioResponse.ok) return 'failed';
    const blob = await audioResponse.blob();
    if (blob.size < 50 * 1024 || blob.size > 20 * 1024 * 1024) return 'failed';

    const uploadResponse = await fetchFn(
      `${base}/stream/cache-upload?vidId=${encodeURIComponent(videoId)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'audio/mp4',
          'X-Carmen-Upload-Token': grant.grant,
        },
        body: blob,
      },
    );
    if (!uploadResponse.ok) return 'failed';
    uploaded.add(videoId);
    return 'stored';
  } catch {
    return 'failed';
  } finally {
    uploading.delete(videoId);
  }
}
