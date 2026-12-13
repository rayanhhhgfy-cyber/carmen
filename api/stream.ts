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
 */

const DEFAULT_INSTANCES = ['yt.chocolatemoo53.com'];
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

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
  let lastStatus = 502;
  for (const host of instances()) {
    try {
      // Resolve the direct itag-140 URL from the instance API, then relay
      // the CDN bytes: the companion proxy itself 403s datacenter IPs
      // (Vercel included, proven live 2026-12-13), while the signed CDN
      // URL it hands out plays from here.
      const meta = await fetch(`https://${host}/api/v1/videos/${encodeURIComponent(videoId)}`, {
        headers: { 'User-Agent': UA },
      });
      if (!meta.ok) {
        lastStatus = `meta ${meta.status}` as any;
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
        continue;
      }
      const upstream = await fetch(picked.url, {
        headers: {
          'User-Agent': UA,
          ...(range ? { Range: range } : {}),
        },
        redirect: 'follow',
      });
      const type = (upstream.headers.get('content-type') || '').toLowerCase();
      if (!upstream.ok || !type.startsWith('audio/') || !upstream.body) {
        lastStatus = `cdn ${upstream.status} ${type}` as any;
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
    } catch {
      lastStatus = 502;
    }
  }
  res.status(502).json({ detail: `backup stream failed (${lastStatus})` });
}
