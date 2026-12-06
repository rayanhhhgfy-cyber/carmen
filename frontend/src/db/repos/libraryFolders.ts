/**
 * Library folders + playlist pins — Phase 8.
 *
 * Port of Spotless's `library.rs` folders/pins, trimmed to Carmen's model:
 *
 *   - folders are one level (no `parent_id` — Spotless nests, Carmen does
 *     not; see `models.ts`), hold playlists, and deleting one moves its
 *     playlists back to the root instead of deleting them;
 *   - pins are playlists only, capped at `MAX_PLAYLIST_PINS` (Spotless's
 *     `MAX_PINS` = 4), rendered first in the Library in pin order.
 *
 * Same dual store as `playlists.ts`: SQLite under Tauri, the KV fallback
 * in the browser build. Every function is a no-op-safe mirror of the other
 * store, so a folder made on the web shows the same as one made on desktop.
 */
import type { LibraryFolder, PlaylistPin } from '../../types/models';
import { MAX_PLAYLIST_PINS } from '../../types/models';
import { getDb } from '../connection';
import { fallbackGet, fallbackSet, usingFallback } from './fallback';

interface FolderRow {
  id: number;
  name: string;
  position: number;
  created_at: number;
  updated_at: number;
}

function mapFolderRow(row: FolderRow): LibraryFolder {
  return {
    id: row.id,
    name: row.name,
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface FolderItemRow {
  playlist_id: number;
  folder_id: number;
  position: number;
}

interface PinRow {
  playlist_id: number;
  position: number;
  pinned_at: number;
}

function mapPinRow(row: PinRow): PlaylistPin {
  return {
    playlistId: row.playlist_id,
    position: row.position,
    pinnedAt: row.pinned_at,
  };
}

/* ── folders ───────────────────────────────────────────────────────────── */

export async function listFolders(): Promise<LibraryFolder[]> {
  if (usingFallback) {
    return [...fallbackGet<LibraryFolder[]>('library_folders', [])].sort(
      (a, b) => a.position - b.position || a.createdAt - b.createdAt,
    );
  }
  const db = await getDb();
  const rows = await db.select<FolderRow[]>(
    'SELECT * FROM library_folders ORDER BY position ASC, created_at ASC',
  );
  return rows.map(mapFolderRow);
}

export async function createFolder(name: string): Promise<number> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Give the folder a name.');
  const now = Date.now();
  if (usingFallback) {
    const list = fallbackGet<LibraryFolder[]>('library_folders', []);
    const id = Math.max(0, ...list.map((folder) => folder.id)) + 1;
    list.push({ id, name: trimmed, position: list.length, createdAt: now, updatedAt: now });
    fallbackSet('library_folders', list);
    return id;
  }
  const db = await getDb();
  const position = await db
    .select<{ n: number }[]>('SELECT COUNT(*) AS n FROM library_folders')
    .then((rows) => Number(rows[0]?.n ?? 0));
  const result = await db.execute(
    `INSERT INTO library_folders (name, position, created_at, updated_at)
     VALUES ($1, $2, $3, $4)`,
    [trimmed, position, now, now],
  );
  return Number(result.lastInsertId ?? 0);
}

export async function renameFolder(id: number, name: string): Promise<void> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Give the folder a name.');
  if (usingFallback) {
    fallbackSet(
      'library_folders',
      fallbackGet<LibraryFolder[]>('library_folders', []).map((folder) =>
        folder.id === id ? { ...folder, name: trimmed, updatedAt: Date.now() } : folder,
      ),
    );
    return;
  }
  const db = await getDb();
  await db.execute('UPDATE library_folders SET name = $1, updated_at = $2 WHERE id = $3', [
    trimmed,
    Date.now(),
    id,
  ]);
}

/**
 * Delete a folder. Its playlists move back to the root — nothing the user
 * made is lost with it (Spotless's `delete_folder` behaves the same way).
 */
export async function deleteFolder(id: number): Promise<void> {
  if (usingFallback) {
    fallbackSet(
      'library_folders',
      fallbackGet<LibraryFolder[]>('library_folders', []).filter((folder) => folder.id !== id),
    );
    fallbackSet(
      'playlist_folder_items',
      fallbackGet<FolderItemRow[]>('playlist_folder_items', []).filter(
        (row) => row.folder_id !== id,
      ),
    );
    return;
  }
  const db = await getDb();
  // The FK on playlist_folder_items is ON DELETE CASCADE, so removing the
  // folder drops its membership rows and the playlists land at the root.
  await db.execute('DELETE FROM library_folders WHERE id = $1', [id]);
}

/** Playlist ids in a folder, in stored order. */
export async function listFolderPlaylists(folderId: number): Promise<number[]> {
  if (usingFallback) {
    return fallbackGet<FolderItemRow[]>('playlist_folder_items', [])
      .filter((row) => row.folder_id === folderId)
      .sort((a, b) => a.position - b.position)
      .map((row) => row.playlist_id);
  }
  const db = await getDb();
  const rows = await db.select<{ playlist_id: number }[]>(
    'SELECT playlist_id FROM playlist_folder_items WHERE folder_id = $1 ORDER BY position ASC',
    [folderId],
  );
  return rows.map((row) => row.playlist_id);
}

/** Which folder each playlist sits in (`playlistId → folderId`). */
export async function listFolderMembership(): Promise<Map<number, number>> {
  const membership = new Map<number, number>();
  if (usingFallback) {
    for (const row of fallbackGet<FolderItemRow[]>('playlist_folder_items', [])) {
      membership.set(row.playlist_id, row.folder_id);
    }
    return membership;
  }
  const db = await getDb();
  const rows = await db.select<FolderItemRow[]>('SELECT * FROM playlist_folder_items');
  for (const row of rows) membership.set(row.playlist_id, row.folder_id);
  return membership;
}

/**
 * Move a playlist into a folder, or `null` to move it back to the root.
 * Appends at the end of the folder; a playlist already in the target folder
 * stays where it is.
 */
export async function movePlaylistToFolder(
  playlistId: number,
  folderId: number | null,
): Promise<void> {
  if (usingFallback) {
    const rows = fallbackGet<FolderItemRow[]>('playlist_folder_items', []).filter(
      (row) => row.playlist_id !== playlistId,
    );
    if (folderId !== null) {
      const position = rows.filter((row) => row.folder_id === folderId).length;
      rows.push({ playlist_id: playlistId, folder_id: folderId, position });
    }
    fallbackSet('playlist_folder_items', rows);
    return;
  }
  const db = await getDb();
  if (folderId === null) {
    await db.execute('DELETE FROM playlist_folder_items WHERE playlist_id = $1', [playlistId]);
    return;
  }
  const position = await db
    .select<{ n: number }[]>(
      'SELECT COUNT(*) AS n FROM playlist_folder_items WHERE folder_id = $1',
      [folderId],
    )
    .then((rows) => Number(rows[0]?.n ?? 0));
  await db.execute(
    `INSERT INTO playlist_folder_items (playlist_id, folder_id, position)
     VALUES ($1, $2, $3)
     ON CONFLICT(playlist_id) DO UPDATE SET folder_id = excluded.folder_id,
       position = excluded.position`,
    [playlistId, folderId, position],
  );
}

/* ── pins ──────────────────────────────────────────────────────────────── */

export async function listPins(): Promise<PlaylistPin[]> {
  if (usingFallback) {
    return [...fallbackGet<PlaylistPin[]>('library_pins', [])].sort(
      (a, b) => a.position - b.position || a.pinnedAt - b.pinnedAt,
    );
  }
  const db = await getDb();
  const rows = await db.select<PinRow[]>(
    'SELECT * FROM library_pins ORDER BY position ASC, pinned_at ASC',
  );
  return rows.map(mapPinRow);
}

export async function isPinned(playlistId: number): Promise<boolean> {
  const pins = await listPins();
  return pins.some((pin) => pin.playlistId === playlistId);
}

/**
 * Pin a playlist at the end of the pinned list. Idempotent — pinning an
 * already-pinned playlist leaves it where it is. Returns `false` when the
 * pin cap (`MAX_PLAYLIST_PINS`) is hit, so the UI can say so instead of
 * silently dropping the pin.
 */
export async function pinPlaylist(playlistId: number): Promise<boolean> {
  const pins = await listPins();
  if (pins.some((pin) => pin.playlistId === playlistId)) return true;
  if (pins.length >= MAX_PLAYLIST_PINS) return false;
  const now = Date.now();
  if (usingFallback) {
    fallbackSet('library_pins', [
      ...pins,
      { playlistId, position: pins.length, pinnedAt: now },
    ]);
    return true;
  }
  const db = await getDb();
  await db.execute(
    `INSERT INTO library_pins (playlist_id, position, pinned_at)
     VALUES ($1, $2, $3)`,
    [playlistId, pins.length, now],
  );
  return true;
}

export async function unpinPlaylist(playlistId: number): Promise<void> {
  if (usingFallback) {
    const pins = fallbackGet<PlaylistPin[]>('library_pins', [])
      .filter((pin) => pin.playlistId !== playlistId)
      .map((pin, index) => ({ ...pin, position: index }));
    fallbackSet('library_pins', pins);
    return;
  }
  const db = await getDb();
  await db.execute('DELETE FROM library_pins WHERE playlist_id = $1', [playlistId]);
  const rows = await db.select<PinRow[]>(
    'SELECT * FROM library_pins ORDER BY position ASC, pinned_at ASC',
  );
  for (let index = 0; index < rows.length; index += 1) {
    await db.execute('UPDATE library_pins SET position = $1 WHERE playlist_id = $2', [
      index,
      rows[index]!.playlist_id,
    ]);
  }
}
