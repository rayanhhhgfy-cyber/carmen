/**
 * LibriVox API + the live fetchers for audiobooks.
 *
 * LibriVox's public feed (`librivox.org/api/feed/audiobooks`, no key)
 * is exact-title only for `title=` — `title=pride` answers
 * "Audiobooks could not be found" while the full `title=pride and
 * prejudice` works (verified live 2026-12-06) — so the IA
 * advancedsearch in `ia.ts` is the real search engine, and LibriVox
 * here does two jobs: by-id enrichment (narrator, genres, summary for
 * a book page) and an exact-title second source merged into search.
 * `author=` matches the author's last name (`author=Austen` works,
 * `author=Jane Austen` does not).
 */

import {
  applyLibrivox,
  dedupe,
  librivoxUrl,
  metadataUrl,
  parseMetadata,
  parseSearch,
  plain,
  popularUrl,
  queryUrl,
} from './ia';
import type { Audiobook, AudiobookPage } from './types';

const LIBRIVOX_FEED = 'https://librivox.org/api/feed/audiobooks/';

async function fetchJson(url: string, timeoutMs = 15_000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`request failed (${response.status})`);
    return (await response.json()) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

/** The IA identifier behind a LibriVox book's `url_iarchive`, if any. */
export function archiveIdFromLibrivoxBook(book: unknown): string | null {
  if (typeof book !== 'object' || book === null) return null;
  const url = (book as Record<string, unknown>).url_iarchive;
  if (typeof url !== 'string') return null;
  const match = url.match(/archive\.org\/details\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]!) : null;
}

function librivoxBookToAudiobook(book: unknown): Audiobook | null {
  if (typeof book !== 'object' || book === null) return null;
  const rec = book as Record<string, unknown>;
  const id = archiveIdFromLibrivoxBook(book);
  const title = typeof rec.title === 'string' ? rec.title.trim() : '';
  if (!id || !title) return null;
  const authors = Array.isArray(rec.authors) ? rec.authors : [];
  const authorNames = authors
    .map((a) => {
      if (typeof a !== 'object' || a === null) return '';
      const r = a as Record<string, unknown>;
      return [r.first_name, r.last_name]
        .filter((p) => typeof p === 'string' && p)
        .join(' ')
        .trim();
    })
    .filter(Boolean);
  const totalSecs =
    typeof rec.totaltimesecs === 'number' && rec.totaltimesecs > 0
      ? Math.round(rec.totaltimesecs)
      : null;
  const description =
    typeof rec.description === 'string' && rec.description.trim()
      ? plain(rec.description).trim()
      : null;
  return {
    id,
    title,
    author: authorNames.join(', '),
    narrator: null,
    description: description || null,
    thumbnail: `https://archive.org/services/img/${id}`,
    durationSecs: totalSecs,
    chapterCount:
      typeof rec.num_sections === 'string' && /^\d+$/.test(rec.num_sections)
        ? Number(rec.num_sections)
        : null,
    language:
      typeof rec.language === 'string' && rec.language.trim()
        ? rec.language.trim()
        : null,
    genres: [],
    librivoxId: typeof rec.id === 'string' ? rec.id : null,
    librivoxUrl:
      typeof rec.url_librivox === 'string' ? rec.url_librivox : null,
    saved: false,
    progress: null,
  };
}

/**
 * LibriVox exact-title search — a second source for `searchAudiobooks`.
 * Returns [] (never throws) when the title is not an exact match: the
 * API answers `{"error": "Audiobooks could not be found"}` for partial
 * titles, and that is a normal miss, not a failure.
 */
export async function searchLibrivoxExactTitle(query: string): Promise<Audiobook[]> {
  const term = query.trim();
  if (!term) return [];
  try {
    const url =
      `${LIBRIVOX_FEED}?title=${encodeURIComponent(term)}` +
      `&extended=1&format=json`;
    const payload = await fetchJson(url);
    if (typeof payload !== 'object' || payload === null) return [];
    const books = (payload as Record<string, unknown>).books;
    if (!Array.isArray(books)) return [];
    return books
      .map((b) => librivoxBookToAudiobook(b))
      .filter((b): b is Audiobook => b !== null);
  } catch {
    return [];
  }
}

/** LibriVox by project id — the enrichment call for a book page. */
export async function fetchLibrivoxById(librivoxId: string): Promise<unknown | null> {
  try {
    return await fetchJson(librivoxUrl(librivoxId), 6_000);
  } catch {
    return null;
  }
}

/** Books whose title or author matches, most downloaded first (every recording of a title). */
export async function searchAudiobooks(query: string): Promise<Audiobook[]> {
  const url = queryUrl(query, 30);
  if (!url) return [];
  const [iaBooks, lvBooks] = await Promise.all([
    fetchJson(url, 12_000)
      .then((payload) => parseSearch(payload))
      .catch(() => [] as Audiobook[]),
    searchLibrivoxExactTitle(query),
  ]);
  const seen = new Set(iaBooks.map((b) => b.id));
  for (const book of lvBooks) {
    if (!seen.has(book.id)) {
      seen.add(book.id);
      iaBooks.push(book);
    }
  }
  return iaBooks;
}

/** A genre's books, one card per title, `page` from 1. */
export async function fetchAudiobooksByGenre(
  genre: string,
  page = 1,
  rows = 60,
): Promise<Audiobook[]> {
  const subject = genre.trim() && genre.trim() !== 'popular' ? genre.trim() : null;
  const payload = await fetchJson(popularUrl(subject, rows, Math.max(1, page)), 12_000);
  return dedupe(parseSearch(payload));
}

/** Popular books (most downloaded), one card per title. */
export async function fetchPopularAudiobooks(rows = 16): Promise<Audiobook[]> {
  const payload = await fetchJson(popularUrl(null, rows * 2, 1), 12_000);
  return dedupe(parseSearch(payload)).slice(0, rows);
}

/** Books in a language (IA language code, e.g. `ara` for Arabic). */
export async function fetchAudiobooksByLanguage(
  language: string,
  rows = 30,
): Promise<Audiobook[]> {
  const payload = await fetchJson(popularUrl(null, rows, 1, language), 12_000);
  return dedupe(parseSearch(payload));
}

/**
 * The book page: IA metadata → chapters, then LibriVox by-id for the
 * narrator/genres/summary (best-effort, 6 s — a slow LibriVox must not
 * block the chapters). Throws when the item has no playable chapters.
 */
export async function fetchAudiobookPage(bookId: string): Promise<AudiobookPage> {
  const payload = await fetchJson(metadataUrl(bookId), 15_000);
  const parsed = parseMetadata(payload);
  if (!parsed) throw new Error('This audiobook has no chapters to play');
  const { page, librivoxId } = parsed;
  if (librivoxId) {
    const lv = await fetchLibrivoxById(librivoxId);
    if (lv) applyLibrivox(page, lv);
  }
  return page;
}
