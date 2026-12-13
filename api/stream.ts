/**
 * GET /api/stream?vidId=… — same-origin backup audio relay.
 *
 * Every datacenter IP Carmen owns (Render, Vercel, the demo relay) is
 * bot-checked by YouTube for uncached tracks (proven live 2026-12-13:
 * Al-Mulk and Kifak Inta both 502 "Sign in to confirm you're not a bot"
 * on all three). A public Invidious instance's companion extractor still
 * answers, and its `latest_version?itag=140&local=true` endpoint proxies
 * the AAC/m4a audio with range support — but it sends no CORS headers,
 * so the browser cannot fetch it for downloads, and an <audio> element
 * pointed straight at it depends on the instance's redirect behaviour.
 * This function relays it same-origin instead: range in, range out,
 * audio/mp4 only, so playback AND offline downloads work with no Carmen
 * server in the path at all.
 *
 * Instances: INVIDIOUS_INSTANCES (comma-separated hosts) first, then the
 * built-in default proven live on 2026-12-13. The browser UA + watch-page
 * Referer are required — without them the companion answers 403.
 *
 * RE-VERIFIED 2026-12-13 (live, Al-Mulk + Kifak Inta): from Vercel the
 * instance API itself now answers `meta 403` (~0.9–1.4s) — the instance
 * blocks datacenter IPs at the API layer too, while the same request
 * from a clean IP answers 200. So this leg currently resolves nothing
 * from Vercel either; its job is to fail FAST and explicitly (per-fetch
 * timeouts, a 2.8s first-byte deadline, a 2-min per-host latch after a
 * 403, and a 502 body carrying `code` + per-host `attempts`) so the
 * player falls through immediately instead of hanging on a dead leg.
 */

const DEFAULT_INSTANCES = ['yt.chocolatemoo53.com'];
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

/** Per-fetch timeout (meta + CDN headers) — never hang on a dead leg. */
const FETCH_TIMEOUT_MS = 1800;
/** Whole-leg first-byte deadline: degrade inside ~3s, always. */
const DEADLINE_MS = 2800;
/** A host that 403s this deployment's IP stays latched this long. */
const HOST_LATCH_MS = 120 * 1000;
const hostLatchedUntil = new Map<string, number>();

function instances(): string[] {
  const env = (process.env.INVIDIOUS_INSTANCES || '')
    .split(',')
    .map((h) => h.trim().replace(/^https?:\/\//, '').replace(/\/+$/, ''))
    .filter(Boolean);
  return [...new Set([...env, ...DEFAULT_INSTANCES])];
}

export default async function handler(req: any, res: any): Promise<void> {
  const videoId = String(req.query?.vidId || '');
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
    res.status(400).json({ detail: 'bad vidId' });
    return;
  }
  const range = typeof req.headers?.range === 'string' ? req.headers.range : undefined;
  res.setHeader('Cache-Control', 'no-store');
  const startedAt = Date.now();
  const attempts: Array<{ host: string; stage: string; status: number | string; ms: number }> = [];
  let lastStatus: number | string = 502;
  for (const host of instances()) {
    if (Date.now() - startedAt >= DEADLINE_MS) break;
    const latchedUntil = hostLatchedUntil.get(host) ?? 0;
    if (Date.now() < latchedUntil) {
      attempts.push({ host, stage: 'latch', status: 403, ms: 0 });
      lastStatus = 'meta 403 (latched)';
      continue;
    }
    const hostStartedAt = Date.now();
    try {
      // Resolve the direct itag-140 URL from the instance API, then relay
      // the CDN bytes: the companion proxy itself 403s datacenter IPs
      // (Vercel included, proven live 2026-12-13), while the signed CDN
      // URL it hands out plays from here.
      const meta = await fetch(`https://${host}/api/v1/videos/${encodeURIComponent(videoId)}`, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!meta.ok) {
        lastStatus = `meta ${meta.status}`;
        attempts.push({ host, stage: 'meta', status: meta.status, ms: Date.now() - hostStartedAt });
        // A 403 here is the instance refusing this deployment's IP —
        // latch it so repeat plays degrade instantly.
        if (meta.status === 403) hostLatchedUntil.set(host, Date.now() + HOST_LATCH_MS);
        await meta.body?.cancel().catch(() => undefined);
        continue;
      }
      const payload: any = await meta.json().catch(() => null);
      const formats: any[] = Array.isArray(payload?.adaptiveFormats) ? payload.adaptiveFormats : [];
      const picked =
        formats.find((f) => String(f?.itag) === '140' && typeof f?.url === 'string') ||
        formats.find(
          (f) => typeof f?.type === 'string' && f.type.startsWith('audio/mp4') && typeof f?.url === 'string',
        );
      if (!picked) {
        lastStatus = 502;
        attempts.push({ host, stage: 'meta', status: 'no itag140', ms: Date.now() - hostStartedAt });
        continue;
      }
      // Timeout covers time-to-headers only: an AbortSignal.timeout
      // left armed would cut the audio body mid-song.
      const cdnAbort = new AbortController();
      const cdnTimer = setTimeout(() => cdnAbort.abort(), FETCH_TIMEOUT_MS);
      let upstream: Response;
      try {
        upstream = await fetch(picked.url, {
          headers: {
            'User-Agent': UA,
            ...(range ? { Range: range } : {}),
          },
          redirect: 'follow',
          signal: cdnAbort.signal,
        });
      } finally {
        clearTimeout(cdnTimer);
      }
      const type = (upstream.headers.get('content-type') || '').toLowerCase();
      if (!upstream.ok || !type.startsWith('audio/') || !upstream.body) {
        lastStatus = `cdn ${upstream.status} ${type}`;
        attempts.push({ host, stage: 'cdn', status: upstream.status, ms: Date.now() - hostStartedAt });
        await upstream.body?.cancel().catch(() => undefined);
        continue;
      }
      res.status(upstream.status);
      res.setHeader('Content-Type', 'audio/mp4');
      res.setHeader('Accept-Ranges', 'bytes');
      for (const name of ['content-length', 'content-range']) {
        const value = upstream.headers.get(name);
        if (value) res.setHeader(name, value);
      }
      const reader = upstream.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      res.end();
      return;
    } catch (error) {
      lastStatus = 502;
      attempts.push({
        host,
        stage: 'fetch',
        status: error instanceof Error ? error.name : 'error',
        ms: Date.now() - hostStartedAt,
      });
    }
  }
  res.status(502).json({
    detail: `backup stream failed (${lastStatus})`,
    code: 'backup_unavailable',
    attempts,
    ms: Date.now() - startedAt,
  });
}
