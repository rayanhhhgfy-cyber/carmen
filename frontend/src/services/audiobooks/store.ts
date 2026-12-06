/**
 * Audiobook persistence — saved books and cached book pages.
 *
 * Same mechanism as the podcast store: the `settings` key/value repo
 * (IndexedDB in the browser), JSON blobs under `audiobooks.*` keys.
 * A synchronous in-memory cache sits in front so the Library tab and
 * the book page can read saved state without awaiting.
 *
 * Per-chapter resume positions live in the *podcast* progress store
 * (chapters are `ABOOK:` podcast episodes — see `playback.ts`), so
 * this store never duplicates them; `bookProgress` in `playback.ts`
 * derives a book's fraction from those positions.
 */

import { getSetting, setSetting } from '../../db/repos/settings';
import type { AudiobookPage } from './types';
import type { Audiobook, AudiobookSaved } from './types';

const SAVED_KEY = 'audiobooks.saved.v1';
const FINISHED_KEY = 'audiobooks.finishedChapters.v1';
const PAGE_CACHE_PREFIX = 'audiobooks.page.v1.';

function pageCacheKey(bookId: string): string {
  let hash = 0;
  for (let i = 0; i < bookId.length; i++) {
    hash = (hash * 31 + bookId.charCodeAt(i)) | 0;
  }
  return `${PAGE_CACHE_PREFIX}${Math.abs(hash).toString(36)}`;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as T;
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

// ── In-memory cache (hydrated at boot, written through on every change) ──

let savedCache: AudiobookSaved[] = [];
/**
 * Chapter ids (`ABOOK:…`) played to the end. The podcast progress
 * store *clears* a finished episode's position, so without this set a
 * finished chapter would look never-started and a finished book would
 * offer to "resume" at chapter 1.
 */
let finishedCache: string[] = [];
let hydrated = false;

export function isAudiobookStoreHydrated(): boolean {
  return hydrated;
}

export async function hydrateAudiobookStore(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  const [savedRaw, finishedRaw] = await Promise.all([
    getSetting(SAVED_KEY).catch(() => null),
    getSetting(FINISHED_KEY).catch(() => null),
  ]);
  savedCache = parseJson<AudiobookSaved[]>(savedRaw, []);
  finishedCache = parseJson<string[]>(finishedRaw, []);
}

/** Synchronous read for the player saver — valid after boot hydration. */
export function isChapterFinishedSync(chapterId: string): boolean {
  return finishedCache.includes(chapterId);
}

export async function markChapterFinished(chapterId: string): Promise<void> {
  await hydrateAudiobookStore();
  if (!finishedCache.includes(chapterId)) {
    finishedCache = [...finishedCache, chapterId];
    await setSetting(FINISHED_KEY, JSON.stringify(finishedCache)).catch(() => {});
  }
}

export async function unmarkChapterFinished(chapterId: string): Promise<void> {
  await hydrateAudiobookStore();
  if (finishedCache.includes(chapterId)) {
    finishedCache = finishedCache.filter((id) => id !== chapterId);
    await setSetting(FINISHED_KEY, JSON.stringify(finishedCache)).catch(() => {});
  }
}

/** Synchronous read for the UI — valid after boot hydration. */
export function getSavedBooksSync(): AudiobookSaved[] {
  return savedCache;
}

export function isBookSaved(bookId: string): boolean {
  return savedCache.some((saved) => saved.id === bookId);
}

export async function getSavedBooks(): Promise<AudiobookSaved[]> {
  await hydrateAudiobookStore();
  return savedCache;
}

export async function saveBook(book: Audiobook): Promise<AudiobookSaved[]> {
  await hydrateAudiobookStore();
  if (!savedCache.some((saved) => saved.id === book.id)) {
    savedCache = [
      {
        id: book.id,
        title: book.title,
        author: book.author,
        thumbnail: book.thumbnail,
        savedAt: Date.now(),
      },
      ...savedCache,
    ];
    await setSetting(SAVED_KEY, JSON.stringify(savedCache)).catch(() => {});
  }
  return savedCache;
}

export async function unsaveBook(bookId: string): Promise<AudiobookSaved[]> {
  await hydrateAudiobookStore();
  savedCache = savedCache.filter((saved) => saved.id !== bookId);
  await setSetting(SAVED_KEY, JSON.stringify(savedCache)).catch(() => {});
  return savedCache;
}

// ── Book page cache (a book's chapters never change) ─────────────────────

export async function getCachedPage(bookId: string): Promise<AudiobookPage | null> {
  const raw = await getSetting(pageCacheKey(bookId)).catch(() => null);
  const page = parseJson<AudiobookPage | null>(raw, null);
  return page && Array.isArray(page.chapters) ? page : null;
}

export async function setCachedPage(page: AudiobookPage): Promise<void> {
  await setSetting(pageCacheKey(page.book.id), JSON.stringify(page)).catch(() => {});
}
