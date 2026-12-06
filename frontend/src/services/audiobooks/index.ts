/**
 * Audiobook services — public surface (Phase 4).
 *
 * - `ia` — Internet Archive URL builders + response parsing
 *   (advancedsearch discovery, metadata chapter files);
 * - `librivox` — LibriVox API (by-id enrichment, exact-title search)
 *   and the live fetchers (search, genre, popular, language, page);
 * - `store` — saved books + cached book pages;
 * - `playback` — chapter ↔ Track bridge, book progress / resume,
 *   chapter + whole-book downloads.
 */

export * from './types';
export * from './ia';
export * from './librivox';
export * from './store';
export * from './playback';
