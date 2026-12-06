/**
 * Podcast services — public surface (Phase 3).
 *
 * - `rss` — feed fetch + parse (RSS/Atom, enclosures, itunes:duration,
 *   podcast:chapters links);
 * - `itunes` — keyless Apple Podcasts directory search (shows + episodes);
 * - `opml` — subscription import / export;
 * - `sponsorblock` — YouTube-backed segment skips (dormant for RSS
 *   episodes — the API is YouTube-id keyed; see that module);
 * - `chapters` — Podlove JSON chapters + show-notes timestamps;
 * - `store` — follows, resume positions, episode cache;
 * - `playback` — episode ↔ Track bridge, downloads, feed refresh.
 */

export * from './types';
export * from './rss';
export * from './itunes';
export * from './opml';
export * from './sponsorblock';
export * from './chapters';
export * from './store';
export * from './playback';
