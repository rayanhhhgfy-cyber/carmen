/**
 * Spotify data-export import — Phase 8.
 *
 * Spotify's "Download your data" export is a zip of JSON; the playlist
 * files are `Playlist1.json`, `Playlist2.json`, … and `YourLibrary.json`
 * (Spotless's `spotify.rs` reads the same files, told apart by their keys
 * rather than their names, so a renamed file still works — this does the
 * same). Each playlist row carries a track name + artist + album + Spotify
 * URI; rows that are episodes, audiobook chapters or blank carry no track
 * and count as `skipped`, never as invented songs.
 *
 * Resolving is best-effort by title + artist search against the existing
 * `/search` endpoint (the same search the Search page uses): the first
 * result whose title or artist actually overlaps the source wins, and a
 * track with no overlapping result is reported `not_found` — never
 * silently dropped and never guessed. No Spotify credentials are involved
 * anywhere: the export is the user's own file, read entirely on-device.
 */
import { apiGet } from '../api';
import type { Track } from '../types/models';
import { normalizeList } from '../utils/track';

/** One song as the export describes it. Everything but the title is optional. */
export interface ExportTrack {
  title: string;
  artists: string[];
  album: string | null;
}

/** One playlist from the export, with its unusable rows counted, not hidden. */
export interface ExportPlaylist {
  name: string;
  tracks: ExportTrack[];
  /** Rows that aren't songs (episodes, audiobooks, blank rows). */
  skipped: number;
}

export interface ParsedSpotifyExport {
  lists: ExportPlaylist[];
  /** Saved albums in `YourLibrary.json` — not imported (Carmen has no saved-album library). */
  savedAlbums: number;
  /** Followed artists in `YourLibrary.json` — not imported, same reason. */
  followedArtists: number;
}

const EXPORT_ERROR = 'That file is not a Spotify export playlist file.';

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * `spotify:local:<artist>:<album>:<title>:<seconds>` — a file the user
 * added to Spotify themselves (Spotless's `parse_local_uri`). The title
 * may itself contain colons, so the seconds are the last segment.
 */
function parseLocalUri(uri: string): ExportTrack | null {
  const rest = uri.startsWith('spotify:local:') ? uri.slice('spotify:local:'.length) : null;
  if (rest === null) return null;
  const parts = rest.split(':');
  if (parts.length < 4) return null;
  const decode = (value: string): string => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  const title = nonEmpty(decode(parts.slice(2, -1).join(':')));
  const artist = nonEmpty(decode(parts[0] ?? ''));
  if (!title) return null;
  return { title, artists: artist ? [artist] : [], album: nonEmpty(decode(parts[1] ?? '')) };
}

function exportItemToTrack(item: unknown): ExportTrack | null {
  const row = asRecord(item);
  if (!row) return null;
  const track = asRecord(row.track);
  if (track) {
    const title = nonEmpty(track.trackName);
    if (!title) return null;
    const artist = nonEmpty(track.artistName);
    return {
      title,
      artists: artist ? [artist] : [],
      album: nonEmpty(track.albumName),
    };
  }
  const local = asRecord(row.localTrack);
  if (local) {
    const uri = typeof local.uri === 'string' ? local.uri : '';
    return parseLocalUri(uri);
  }
  return null;
}

function readPlaylistsJson(root: Record<string, unknown>): ExportPlaylist[] {
  const rawLists = Array.isArray(root.playlists) ? root.playlists : [];
  const lists: ExportPlaylist[] = [];
  for (const raw of rawLists) {
    const list = asRecord(raw);
    if (!list) continue;
    const name = nonEmpty(list.name) ?? 'Untitled playlist';
    const items = Array.isArray(list.items) ? list.items : [];
    const tracks: ExportTrack[] = [];
    let skipped = 0;
    for (const item of items) {
      const track = exportItemToTrack(item);
      if (track) tracks.push(track);
      else skipped += 1;
    }
    lists.push({ name, tracks, skipped });
  }
  return lists;
}

function readLibraryJson(root: Record<string, unknown>): ParsedSpotifyExport {
  const lists: ExportPlaylist[] = [];
  const rawTracks = Array.isArray(root.tracks) ? root.tracks : [];
  const liked: ExportTrack[] = [];
  let skipped = 0;
  for (const raw of rawTracks) {
    const row = asRecord(raw);
    const title = row ? nonEmpty(row.track) : null;
    if (!title) {
      skipped += 1;
      continue;
    }
    const artist = row ? nonEmpty(row.artist) : null;
    liked.push({
      title,
      artists: artist ? [artist] : [],
      album: row ? nonEmpty(row.album) : null,
    });
  }
  if (liked.length > 0) {
    lists.push({ name: 'Liked Songs', tracks: liked, skipped });
  }
  const albums = Array.isArray(root.albums) ? root.albums : [];
  const artists = Array.isArray(root.artists) ? root.artists : [];
  return { lists, savedAlbums: albums.length, followedArtists: artists.length };
}

/**
 * Parse one export JSON file (a `Playlist*.json` or `YourLibrary.json`).
 * The shape is told apart by its keys, not its filename. Throws when the
 * file is not an export file at all — a streaming-history file (a bare
 * array) is not a playlist file either, and says so instead of importing
 * nothing and calling it a success.
 */
export function parseSpotifyExport(text: string): ParsedSpotifyExport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(EXPORT_ERROR);
  }
  if (Array.isArray(parsed)) {
    throw new Error('That is a streaming-history file, not a playlist file — pick a Playlist file or YourLibrary.json.');
  }
  const root = asRecord(parsed);
  if (!root) throw new Error(EXPORT_ERROR);
  if ('playlists' in root) {
    return { lists: readPlaylistsJson(root), savedAlbums: 0, followedArtists: 0 };
  }
  if ('tracks' in root || 'artists' in root) {
    return readLibraryJson(root);
  }
  throw new Error(EXPORT_ERROR);
}

/* ── resolving ─────────────────────────────────────────────────────────── */

/** One export track after resolving: the match, or the honest miss. */
export interface ExportResolveResult {
  source: ExportTrack;
  status: 'matched' | 'not_found' | 'error';
  track: Track | null;
}

export interface ExportResolveSummary {
  total: number;
  matched: number;
  notFound: number;
  error: number;
}

export interface ExportResolveOutcome {
  results: ExportResolveResult[];
  summary: ExportResolveSummary;
}

function words(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9\u0600-\u06ff]+/u)
    .filter((word) => word.length >= 3);
}

/**
 * Does this search result actually look like the source track? The title
 * or the artist has to share a word — the top hit for a common title is
 * often a different song, and matching it anyway would be inventing the
 * user's library. (Spotless's matcher scores the same overlap; this is
 * the one-gate version of it.)
 */
export function resultMatchesSource(source: ExportTrack, candidate: Track): boolean {
  const titleWords = new Set(words(source.title));
  const candidateTitleWords = words(candidate.title);
  if (candidateTitleWords.some((word) => titleWords.has(word))) return true;
  const artistLine = candidate.artist.toLowerCase();
  return source.artists.some((artist) => {
    const name = artist.toLowerCase();
    if (artistLine.includes(name) || name.includes(artistLine)) return true;
    return words(artist).some((word) => artistLine.includes(word));
  });
}

async function searchSongs(query: string): Promise<Track[]> {
  const payload = await apiGet('/search', { query, filter: 'songs', limit: 5 });
  return normalizeList(payload);
}

async function resolveOne(
  source: ExportTrack,
  search: (query: string) => Promise<Track[]>,
): Promise<ExportResolveResult> {
  const query = [source.title, ...source.artists].filter(Boolean).join(' ');
  try {
    const candidates = await search(query);
    const match = candidates.find((candidate) => resultMatchesSource(source, candidate));
    if (!match) return { source, status: 'not_found', track: null };
    return { source, status: 'matched', track: match };
  } catch {
    return { source, status: 'error', track: null };
  }
}

/**
 * Resolve every track of one export playlist, three searches at a time,
 * in playlist order. `onProgress` fires per track with the real counts —
 * the dialog renders those directly, never a fake spinner.
 */
export async function resolveExportPlaylist(
  list: ExportPlaylist,
  onProgress?: (done: number, total: number, result: ExportResolveResult) => void,
  search: (query: string) => Promise<Track[]> = searchSongs,
): Promise<ExportResolveOutcome> {
  const total = list.tracks.length;
  const results: ExportResolveResult[] = new Array(total);
  let next = 0;
  let done = 0;
  const workers = Array.from({ length: Math.min(3, Math.max(total, 1)) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= total) return;
      const result = await resolveOne(list.tracks[index]!, search);
      results[index] = result;
      done += 1;
      onProgress?.(done, total, result);
    }
  });
  await Promise.all(workers);
  const summary: ExportResolveSummary = {
    total,
    matched: results.filter((r) => r.status === 'matched').length,
    notFound: results.filter((r) => r.status === 'not_found').length,
    error: results.filter((r) => r.status === 'error').length,
  };
  return { results, summary };
}
