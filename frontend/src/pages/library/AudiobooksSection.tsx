/**
 * Audiobooks section — the Library's Audiobooks tab: saved books,
 * in-progress first, each with its listened fraction. Tapping a book
 * opens its detail page (`#/audiobooks?book=…`), where chapters,
 * resume and downloads live.
 *
 * Progress comes from the cached book pages (see
 * `services/audiobooks/store.ts`): a book with no cached page yet has
 * no bar until its detail page is opened once.
 */

import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { Button } from '../../components/ui';
import {
  bookProgress,
  getCachedPage,
  getSavedBooks,
  type AudiobookSaved,
} from '../../services/audiobooks';

export default function AudiobooksSection() {
  const navigate = useNavigate();
  const [saved, setSaved] = useState<AudiobookSaved[]>([]);
  const [progress, setProgress] = useState<Record<string, number | null>>({});
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const list = await getSavedBooks();
      if (!alive) return;
      setSaved(list);
      const next: Record<string, number | null> = {};
      for (const entry of list) {
        const cached = await getCachedPage(entry.id);
        next[entry.id] = cached ? bookProgress(cached) : null;
      }
      if (!alive) return;
      setProgress(next);
      setLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, []);

  if (loading) {
    return <p className="py-8 text-center text-sm text-muted">Loading audiobooks…</p>;
  }

  if (!saved.length) {
    return (
      <div className="rounded-2xl border border-line bg-surface/60 p-6 text-center">
        <p className="font-bold">No audiobooks in your library</p>
        <p className="mt-1 text-sm text-muted">
          Open a book from the Audiobooks tab and save it — it will wait
          for you here, with your place kept.
        </p>
        <div className="mt-4">
          <Button onClick={() => navigate('/audiobooks')}>Browse audiobooks</Button>
        </div>
      </div>
    );
  }

  const sorted = [...saved].sort((a, b) => {
    const pa = progress[a.id] ?? 0;
    const pb = progress[b.id] ?? 0;
    const aActive = pa > 0 && pa < 1 ? 1 : 0;
    const bActive = pb > 0 && pb < 1 ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    return b.savedAt - a.savedAt;
  });

  return (
    <div className="flex flex-col gap-2">
      {sorted.map((entry) => {
        const fraction = progress[entry.id] ?? null;
        return (
          <button
            key={entry.id}
            type="button"
            onClick={() => navigate(`/audiobooks?book=${encodeURIComponent(entry.id)}`)}
            className="w-full rounded-2xl border border-line bg-surface/60 p-3 text-left hover:border-accent"
          >
            <div className="flex items-start gap-3">
              {entry.thumbnail ? (
                <img
                  src={entry.thumbnail}
                  alt=""
                  className="size-14 shrink-0 rounded-xl object-cover"
                  loading="lazy"
                />
              ) : (
                <div className="size-14 shrink-0 rounded-xl bg-surface-muted" aria-hidden />
              )}
              <div className="min-w-0 flex-1">
                <span className="block truncate text-sm font-bold">{entry.title}</span>
                <span className="block truncate text-xs text-muted">{entry.author}</span>
                {fraction !== null && fraction > 0 ? (
                  <>
                    <span className="mt-1.5 block h-1 overflow-hidden rounded-full bg-surface-muted">
                      <span
                        className="block h-full rounded-full bg-accent"
                        style={{ width: `${Math.min(100, fraction * 100)}%` }}
                      />
                    </span>
                    <span className="mt-1 block text-[11px] text-muted">
                      {fraction >= 1
                        ? 'Finished'
                        : `${Math.round(fraction * 100)}% listened — continue`}
                    </span>
                  </>
                ) : null}
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}
