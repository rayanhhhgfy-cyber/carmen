/**
 * Spotify export import dialog — Phase 8.
 *
 * A three-act flow that never leaves this dialog:
 *
 *   1. **pick** — the user picks one export JSON file (`Playlist*.json`
 *      or `YourLibrary.json` from Spotify's "Download your data" zip);
 *      the parsed playlists are listed with their track counts and how
 *      many rows were not songs, and the user chooses which to import;
 *   2. **resolving** — each chosen playlist is matched track-by-track
 *      against YouTube Music with live progress and real counts;
 *   3. **done** — the honest per-playlist report: how many resolved, how
 *      many did not (listed by name, never silently dropped), and the
 *      playlist that was created from the matches.
 *
 * The link-based import lives in `SpotifyImportDialog`; this one is the
 * file-based twin, and the two never share state.
 */
import { useRef, useState } from 'react';

import { Button, Spinner } from '../../components/ui';
import { Dialog, DialogActions, DialogContent, DialogTitle } from '../../components/ui/Overlay';
import { addTrackToPlaylist, createPlaylist } from '../../db/repos/playlists';
import { notify } from '../../utils/downloadsStore';
import {
  parseSpotifyExport,
  resolveExportPlaylist,
  type ExportPlaylist,
  type ExportResolveOutcome,
  type ParsedSpotifyExport,
} from '../../services/spotifyExport';

interface SpotifyExportDialogProps {
  open: boolean;
  onClose: () => void;
  /** Jump to the newly created playlist (the parent owns the detail view). */
  onOpenPlaylist: (playlistId: number) => void;
  /** Reload the parent's playlist list after an import lands. */
  onImported: () => void;
}

type Step = 'pick' | 'resolving' | 'done';

/** One playlist's finished report, shown in the `done` step. */
interface PlaylistReport {
  name: string;
  playlistId: number | null;
  outcome: ExportResolveOutcome;
  skipped: number;
}

function displayArtists(track: { title: string; artists: string[] }): string {
  return track.artists.length > 0 ? track.artists.join(', ') : 'Unknown artist';
}

export default function SpotifyExportDialog({
  open,
  onClose,
  onOpenPlaylist,
  onImported,
}: SpotifyExportDialogProps) {
  const [step, setStep] = useState<Step>('pick');
  const [parsed, setParsed] = useState<ParsedSpotifyExport | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [parseError, setParseError] = useState<string | null>(null);
  const [fileName, setFileName] = useState('');
  const [progress, setProgress] = useState({ done: 0, total: 0, name: '' });
  const [reports, setReports] = useState<PlaylistReport[]>([]);
  const [importing, setImporting] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const reset = () => {
    setStep('pick');
    setParsed(null);
    setSelected(new Set());
    setParseError(null);
    setFileName('');
    setProgress({ done: 0, total: 0, name: '' });
    setReports([]);
    setImporting(false);
  };

  const handleClose = () => {
    if (importing) return;
    reset();
    onClose();
  };

  const handleFile = async (file: File | null) => {
    if (!file) return;
    setParseError(null);
    try {
      const text = await file.text();
      const result = parseSpotifyExport(text);
      if (result.lists.length === 0) {
        setParsed(null);
        setSelected(new Set());
        setParseError('That file has no playlists in it.');
        return;
      }
      setParsed(result);
      setSelected(new Set(result.lists.map((_, index) => index)));
      setFileName(file.name);
    } catch (error) {
      setParsed(null);
      setSelected(new Set());
      setParseError(error instanceof Error ? error.message : 'Could not read that file.');
    }
  };

  const handleImport = async () => {
    if (!parsed || importing) return;
    const chosen = parsed.lists.filter((_, index) => selected.has(index));
    if (chosen.length === 0) return;
    setImporting(true);
    setStep('resolving');
    const nextReports: PlaylistReport[] = [];
    try {
      for (const list of chosen) {
        setProgress({ done: 0, total: list.tracks.length, name: list.name });
        const outcome = await resolveExportPlaylist(list, (done, total) => {
          setProgress({ done, total, name: list.name });
        });
        const matched = outcome.results
          .filter((result) => result.status === 'matched' && result.track)
          .map((result) => result.track!);
        let playlistId: number | null = null;
        if (matched.length > 0) {
          playlistId = await createPlaylist(list.name, 'Imported from a Spotify export');
          for (const track of matched) {
            await addTrackToPlaylist(playlistId, track);
          }
        }
        nextReports.push({ name: list.name, playlistId, outcome, skipped: list.skipped });
      }
      setReports(nextReports);
      setStep('done');
      onImported();
      const created = nextReports.filter((report) => report.playlistId !== null).length;
      notify(
        'success',
        created > 0
          ? `Imported ${created} playlist${created === 1 ? '' : 's'} from your Spotify export`
          : 'Nothing matched — no playlists were created',
      );
    } catch {
      notify('error', 'The import stopped early — some playlists may not have been created.');
      setReports(nextReports);
      setStep('done');
    } finally {
      setImporting(false);
    }
  };

  const toggleList = (index: number) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const totalSelected = parsed
    ? parsed.lists.filter((_, index) => selected.has(index)).length
    : 0;

  return (
    <Dialog open={open} onClose={handleClose} fullWidth maxWidth="sm">
      <DialogTitle>Import a Spotify export</DialogTitle>
      <DialogContent>
        {step === 'pick' && (
          <div className="flex flex-col gap-3">
            <p className="m-0 text-sm leading-[1.5] text-muted">
              Pick a playlist file from Spotify&apos;s “Download your data” export — a{' '}
              <code>Playlist*.json</code> file or <code>YourLibrary.json</code>. The file is
              read on this device; every track is matched to YouTube Music by title and
              artist, and anything that doesn&apos;t match is listed, never hidden.
            </p>
            <div>
              <Button variant="text" className="border border-accent/50" onClick={() => fileRef.current?.click()}>
                {fileName ? `Change file (${fileName})` : 'Choose an export file'}
              </Button>
              <input
                ref={fileRef}
                type="file"
                hidden
                accept="application/json,.json"
                onChange={(event) => {
                  void handleFile(event.target.files?.[0] ?? null);
                  event.target.value = '';
                }}
              />
            </div>
            {parseError && (
              <p className="m-0 text-sm leading-[1.5] text-red-500" role="alert">
                {parseError}
              </p>
            )}
            {parsed && (
              <>
                <p className="m-0 text-sm font-semibold">
                  {parsed.lists.length} playlist{parsed.lists.length === 1 ? '' : 's'} in this
                  file
                </p>
                {parsed.savedAlbums > 0 || parsed.followedArtists > 0 ? (
                  <p className="m-0 text-xs leading-[1.5] text-muted">
                    {parsed.savedAlbums > 0 &&
                      `${parsed.savedAlbums} saved album${parsed.savedAlbums === 1 ? '' : 's'}`}
                    {parsed.savedAlbums > 0 && parsed.followedArtists > 0 && ' and '}
                    {parsed.followedArtists > 0 &&
                      `${parsed.followedArtists} followed artist${parsed.followedArtists === 1 ? '' : 's'}`}{' '}
                    are in this file but are not imported — Carmen has no saved-album library.
                  </p>
                ) : null}
                <ul className="m-0 flex list-none flex-col gap-2 p-0">
                  {parsed.lists.map((list: ExportPlaylist, index: number) => (
                    <li key={`${list.name}-${index}`}>
                      <label className="flex cursor-pointer items-start gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={selected.has(index)}
                          onChange={() => toggleList(index)}
                          className="mt-0.5"
                        />
                        <span>
                          <span className="block font-semibold">{list.name}</span>
                          <span className="block text-xs text-muted">
                            {list.tracks.length} track{list.tracks.length === 1 ? '' : 's'}
                            {list.skipped > 0 &&
                              ` · ${list.skipped} row${list.skipped === 1 ? '' : 's'} were not songs`}
                          </span>
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}

        {step === 'resolving' && (
          <div className="flex flex-col items-center gap-3 py-4 text-center">
            <Spinner />
            <p className="m-0 text-sm font-semibold">Matching “{progress.name}”…</p>
            <p className="m-0 text-sm text-muted">
              {progress.done} of {progress.total} tracks
            </p>
          </div>
        )}

        {step === 'done' && (
          <div className="flex flex-col gap-4">
            {reports.map((report) => {
              const unresolved = report.outcome.results.filter(
                (result) => result.status !== 'matched',
              );
              return (
                <div key={report.name} className="flex flex-col gap-1">
                  <p className="m-0 text-sm font-semibold">{report.name}</p>
                  <p className="m-0 text-sm text-muted">
                    {report.outcome.summary.matched} of {report.outcome.summary.total} tracks
                    matched
                    {report.outcome.summary.error > 0 &&
                      ` · ${report.outcome.summary.error} failed to search`}
                    {report.skipped > 0 && ` · ${report.skipped} rows were not songs`}
                    {report.playlistId === null && ' · no playlist created (nothing matched)'}
                  </p>
                  {unresolved.length > 0 && (
                    <details>
                      <summary className="cursor-pointer text-xs text-muted">
                        {unresolved.length} not found — show names
                      </summary>
                      <ul className="m-1 flex list-none flex-col gap-0.5 p-0 text-xs text-muted">
                        {unresolved.map((result, index) => (
                          <li key={`${result.source.title}-${index}`}>
                            {result.source.title} — {displayArtists(result.source)}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                  {report.playlistId !== null && (
                    <div>
                      <Button
                        variant="text"
                        className="!px-0 !text-xs"
                        onClick={() => onOpenPlaylist(report.playlistId!)}
                      >
                        Open playlist
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
            {reports.length === 0 && (
              <p className="m-0 text-sm text-muted">Nothing was imported.</p>
            )}
          </div>
        )}
      </DialogContent>
      <DialogActions>
        {step === 'pick' && (
          <>
            <Button onClick={handleClose}>Cancel</Button>
            <Button
              variant="contained"
              disabled={totalSelected === 0 || importing}
              onClick={() => void handleImport()}
            >
              Import {totalSelected > 0 ? `${totalSelected} playlist${totalSelected === 1 ? '' : 's'}` : ''}
            </Button>
          </>
        )}
        {step === 'done' && <Button onClick={handleClose}>Done</Button>}
      </DialogActions>
    </Dialog>
  );
}
