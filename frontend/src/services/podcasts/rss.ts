/**
 * RSS / Atom podcast feeds — fetch + parse, following Spotless's
 * `podcasts::rss` approach (conditional GET, real User-Agent, size cap)
 * with a DOMParser implementation instead of `feed-rs`.
 *
 * Parsing rules that matter (all learned from real feeds, and covered by
 * `rss.test.ts`):
 * - The enclosure is the first `<enclosure>` / `<media:content>` whose
 *   type is audio, video, or untyped; items without one are not episodes.
 * - `<itunes:duration>` is read raw (`MM:SS` / `H:MM:SS` / seconds):
 *   generic feed parsers read `MM:SS` as seconds.
 * - `<podcast:chapters url="…">` is the Podcasting 2.0 JSON chapters link.
 * - Only the channel-level `<itunes:type>` counts for `serial`.
 * - Notes come from `content:encoded`, else `<description>`; HTML is
 *   stripped to text (scripts dropped) — never rendered raw.
 */

import type { PodcastEpisode, PodcastShow } from './types';

export const PODCAST_USER_AGENT = 'Carmen/1.0 (podcast player)';
/** Large back catalogues run to ~20 MB; this only stops a hostile URL. */
export const MAX_FEED_BYTES = 40 * 1024 * 1024;
export const FEED_FETCH_TIMEOUT_MS = 30_000;

/** The play id for an enclosure URL (Spotless's `RSS_PREFIX` idea). */
export const RSS_PREFIX = 'PODURL:';

export function rssId(url: string): string {
  return `${RSS_PREFIX}${encodeURIComponent(url)}`;
}

export function isRssId(videoId: string): boolean {
  return videoId.startsWith(RSS_PREFIX);
}

export function rssUrl(videoId: string): string | null {
  if (!isRssId(videoId)) return null;
  try {
    return decodeURIComponent(videoId.slice(RSS_PREFIX.length));
  } catch {
    return null;
  }
}

function textOf(el: Element | null | undefined): string {
  return el?.textContent?.trim() ?? '';
}

function childText(parent: Element, ...names: string[]): string {
  for (const name of names) {
    const el = parent.getElementsByTagName(name)[0];
    if (el) {
      const text = textOf(el);
      if (text) return text;
    }
  }
  return '';
}

function childAttr(parent: Element, tag: string, attr: string): string | null {
  const el = parent.getElementsByTagName(tag)[0];
  const value = el?.getAttribute(attr)?.trim();
  return value ? value : null;
}

/** `MM:SS` / `H:MM:SS` / plain seconds → seconds (Spotless's `itunes_durations`). */
export function parseItunesDuration(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const text = raw.trim();
  if (!text) return null;
  if (text.includes(':')) {
    const parts = text.split(':').map((part) => Number(part.trim()));
    if (parts.some((part) => !Number.isFinite(part) || part < 0)) return null;
    if (parts.length === 2) return parts[0]! * 60 + parts[1]!;
    if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
    return null;
  }
  const secs = Number(text);
  return Number.isFinite(secs) && secs >= 0 ? Math.floor(secs) : null;
}

/** Strip HTML to plain text (scripts/styles dropped, entities decoded). */
export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script, style').forEach((el) => el.remove());
  return (doc.body?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function parsePubDate(raw: string): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function parseItem(item: Element, show: PodcastShow): PodcastEpisode | null {
  // The enclosure: first audio/video (or untyped) enclosure or media:content.
  let enclosureUrl: string | null = null;
  let isVideo = false;
  const enclosure = item.getElementsByTagName('enclosure')[0];
  if (enclosure) {
    const url = enclosure.getAttribute('url')?.trim();
    const type = (enclosure.getAttribute('type') ?? '').toLowerCase();
    if (url && (type === '' || type.startsWith('audio') || type.startsWith('video'))) {
      enclosureUrl = url;
      isVideo = type.startsWith('video');
    }
  }
  if (!enclosureUrl) {
    // Atom: <link rel="enclosure" href="…" type="audio/mpeg" />.
    for (const link of Array.from(item.getElementsByTagName('link'))) {
      if (link.getAttribute('rel') !== 'enclosure') continue;
      const url = link.getAttribute('href')?.trim();
      const type = (link.getAttribute('type') ?? '').toLowerCase();
      if (url && (type === '' || type.startsWith('audio') || type.startsWith('video'))) {
        enclosureUrl = url;
        isVideo = type.startsWith('video');
        break;
      }
    }
  }
  if (!enclosureUrl) {
    for (const media of Array.from(item.getElementsByTagName('media:content'))) {
      const url = media.getAttribute('url')?.trim();
      const type = (media.getAttribute('type') ?? media.getAttribute('medium') ?? '').toLowerCase();
      const playable =
        type === '' || type.startsWith('audio') || type.startsWith('video');
      if (url && playable) {
        enclosureUrl = url;
        isVideo = type.startsWith('video') || type === 'video';
        break;
      }
    }
  }
  if (!enclosureUrl) return null;

  const duration =
    parseItunesDuration(childText(item, 'itunes:duration')) ??
    parseItunesDuration(childAttr(item, 'media:content', 'duration'));
  const notes =
    childText(item, 'content:encoded') || childText(item, 'description') || '';
  const chaptersEl = item.getElementsByTagName('podcast:chapters')[0];
  const chaptersUrl = chaptersEl?.getAttribute('url')?.trim() || null;
  const thumb =
    childAttr(item, 'itunes:image', 'href') ||
    childAttr(item, 'media:thumbnail', 'url') ||
    null;

  return {
    id: rssId(enclosureUrl),
    showId: show.feedUrl,
    showTitle: show.title,
    title: childText(item, 'title') || 'Untitled episode',
    description: notes ? htmlToText(notes) : null,
    publishedAt:
      parsePubDate(childText(item, 'pubDate')) ??
      parsePubDate(childText(item, 'updated')) ??
      parsePubDate(childText(item, 'published')),
    durationSecs: duration && duration > 0 ? duration : null,
    enclosureUrl,
    isVideo,
    thumbnail: thumb ?? show.thumbnail,
    guid: childText(item, 'guid') || null,
    chaptersUrl: chaptersUrl?.startsWith('http') ? chaptersUrl : null,
    youtubeVideoId: null,
  };
}

/**
 * Parse feed XML into the show and its playable episodes. Throws on
 * anything that is not a feed (an HTML error page is not a podcast).
 */
export function parseFeed(feedUrl: string, xmlText: string): {
  show: PodcastShow;
  episodes: PodcastEpisode[];
} {
  const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
  const parserError = doc.querySelector('parsererror');
  if (parserError) throw new Error('not a podcast feed: unparseable XML');
  const channel = doc.getElementsByTagName('channel')[0] ?? doc.documentElement;
  const isAtom = doc.documentElement?.tagName.toLowerCase() === 'feed';
  if (!channel || (!doc.getElementsByTagName('channel')[0] && !isAtom)) {
    throw new Error('not a podcast feed: no channel');
  }
  const title = childText(channel, 'title');
  const author =
    childText(channel, 'itunes:author') || childText(channel, 'author') || '';
  const description =
    childText(channel, 'description') || childText(channel, 'subtitle') || '';
  const thumbnail =
    childAttr(channel, 'itunes:image', 'href') ||
    childAttr(channel, 'image', 'url') ||
    childText(channel, 'logo') ||
    null;
  // Only the channel's own <itunes:type> counts — an item's must not leak.
  const head = xmlText.split(/<item[\s>]/i)[0] ?? '';
  const serial = /<itunes:type>\s*serial\s*<\/itunes:type>/i.test(head);

  const show: PodcastShow = {
    id: feedUrl,
    title: title || feedUrl,
    author,
    description: description ? htmlToText(description) : null,
    thumbnail,
    feedUrl,
    itunesId: null,
    episodeCount: null,
    serial,
  };

  const episodes: PodcastEpisode[] = [];
  const entries = [
    ...Array.from(doc.getElementsByTagName('item')),
    ...Array.from(doc.getElementsByTagName('entry')),
  ];
  for (const item of entries) {
    const episode = parseItem(item, show);
    if (episode) episodes.push(episode);
  }
  // An RSS feed with a channel but no playable items is still a feed —
  // the caller shows "no episodes", it is not a parse error.
  return { show, episodes };
}

export interface FetchedFeed {
  show: PodcastShow;
  episodes: PodcastEpisode[];
  etag: string | null;
  lastModified: string | null;
}

/**
 * GET a feed, conditionally when validators are given (a 304 returns
 * `null` — the caller keeps its cached episodes). Same fetch discipline
 * as Spotless: real UA, Accept for feeds, 30 s timeout, size cap.
 */
export async function fetchFeed(
  url: string,
  validators?: { etag?: string | null; lastModified?: string | null },
  fetchImpl: typeof fetch = fetch,
): Promise<FetchedFeed | null> {
  const headers: Record<string, string> = {
    'User-Agent': PODCAST_USER_AGENT,
    Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8',
  };
  if (validators?.etag) headers['If-None-Match'] = validators.etag;
  if (validators?.lastModified) headers['If-Modified-Since'] = validators.lastModified;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FEED_FETCH_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(url, { headers, signal: controller.signal });
  } catch (cause) {
    if ((cause as Error)?.name === 'AbortError') {
      throw new Error('feed fetch timed out');
    }
    throw new Error(`feed fetch failed: ${(cause as Error)?.message ?? 'network error'}`);
  } finally {
    clearTimeout(timeout);
  }

  if (response.status === 304) return null;
  if (!response.ok) throw new Error(`feed fetch failed: HTTP ${response.status}`);
  const length = Number(response.headers.get('content-length') ?? 0);
  if (length > MAX_FEED_BYTES) throw new Error('feed too large');
  const text = await response.text();
  if (text.length > MAX_FEED_BYTES) throw new Error('feed too large');
  const { show, episodes } = parseFeed(url, text);
  return {
    show,
    episodes,
    etag: response.headers.get('etag'),
    lastModified: response.headers.get('last-modified'),
  };
}
