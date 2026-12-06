/**
 * Fallback (browser / non-Tauri) folder + pin storage — Phase 8.
 *
 * In the browser build there is no SQLite, so folders, membership and pins
 * live in the KV fallback store. These tests pin that behaviour: folder
 * CRUD, moving playlists in and out, delete-folder keeping the playlists,
 * pin order, unpin renumbering, and the 4-pin cap.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { memKv } = vi.hoisted(() => ({
  memKv: new Map<string, unknown>(),
}));

vi.mock('../../services/storage', () => ({
  kvRead: <T>(key: string, fallback: T): T =>
    (memKv.has(key) ? memKv.get(key) : fallback) as T,
  kvWrite: (key: string, value: unknown): void => {
    memKv.set(key, value);
  },
}));

import {
  createFolder,
  deleteFolder,
  listFolderMembership,
  listFolderPlaylists,
  listFolders,
  listPins,
  movePlaylistToFolder,
  pinPlaylist,
  renameFolder,
  unpinPlaylist,
} from './libraryFolders';

beforeEach(() => {
  memKv.clear();
});

describe('folders', () => {
  it('creates folders in order and renames one', async () => {
    const first = await createFolder('  Fairuz  ');
    const second = await createFolder('Road trip');
    const folders = await listFolders();
    expect(folders.map((folder) => folder.name)).toEqual(['Fairuz', 'Road trip']);
    expect(folders[0]!.id).toBe(first);
    expect(folders[1]!.id).toBe(second);
    expect(folders[0]!.position).toBe(0);
    expect(folders[1]!.position).toBe(1);

    await renameFolder(first, 'Fairuz mornings');
    expect((await listFolders())[0]!.name).toBe('Fairuz mornings');
  });

  it('refuses an empty folder name', async () => {
    await expect(createFolder('   ')).rejects.toThrow('Give the folder a name.');
    await expect(createFolder('')).rejects.toThrow('Give the folder a name.');
    const id = await createFolder('Keep');
    await expect(renameFolder(id, '  ')).rejects.toThrow('Give the folder a name.');
    expect((await listFolders())[0]!.name).toBe('Keep');
  });

  it('moves playlists into a folder and back to the root', async () => {
    const folder = await createFolder('Chill');
    await movePlaylistToFolder(7, folder);
    await movePlaylistToFolder(9, folder);
    await movePlaylistToFolder(11, null);
    expect(await listFolderPlaylists(folder)).toEqual([7, 9]);
    expect(await listFolderMembership()).toEqual(
      new Map([
        [7, folder],
        [9, folder],
      ]),
    );

    await movePlaylistToFolder(7, null);
    expect(await listFolderPlaylists(folder)).toEqual([9]);
    expect((await listFolderMembership()).has(7)).toBe(false);
  });

  it('deleting a folder keeps its playlists at the root', async () => {
    const folder = await createFolder('Temporary');
    await movePlaylistToFolder(3, folder);
    await movePlaylistToFolder(4, folder);
    await deleteFolder(folder);
    expect(await listFolders()).toEqual([]);
    expect(await listFolderMembership()).toEqual(new Map());
    expect(await listFolderPlaylists(folder)).toEqual([]);
  });
});

describe('pins', () => {
  it('pins in order and unpins with renumbering', async () => {
    expect(await pinPlaylist(1)).toBe(true);
    expect(await pinPlaylist(2)).toBe(true);
    expect(await pinPlaylist(3)).toBe(true);
    expect((await listPins()).map((pin) => pin.playlistId)).toEqual([1, 2, 3]);
    expect((await listPins())[1]!.position).toBe(1);

    await unpinPlaylist(1);
    const pins = await listPins();
    expect(pins.map((pin) => pin.playlistId)).toEqual([2, 3]);
    expect(pins[0]!.position).toBe(0);
    expect(pins[1]!.position).toBe(1);
  });

  it('pinning twice is idempotent and keeps the original slot', async () => {
    await pinPlaylist(5);
    await pinPlaylist(6);
    expect(await pinPlaylist(5)).toBe(true);
    expect((await listPins()).map((pin) => pin.playlistId)).toEqual([5, 6]);
  });

  it('refuses a fifth pin — the cap is 4, like Spotless', async () => {
    for (const id of [1, 2, 3, 4]) expect(await pinPlaylist(id)).toBe(true);
    expect(await pinPlaylist(5)).toBe(false);
    expect((await listPins()).map((pin) => pin.playlistId)).toEqual([1, 2, 3, 4]);

    // Freeing a slot lets the fifth in.
    await unpinPlaylist(2);
    expect(await pinPlaylist(5)).toBe(true);
    expect((await listPins()).map((pin) => pin.playlistId)).toEqual([1, 3, 4, 5]);
  });
});
