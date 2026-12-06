/**
 * Audiobooks page — free public-domain audiobooks (Phase 4, Spotless
 * audiobooks: the approach is Spotless's — LibriVox / Internet Archive,
 * IA advancedsearch for discovery, IA metadata for chapters, LibriVox
 * for narrator/genres — the code here is Carmen's own).
 *
 * - **Browse**: most-downloaded books, genre shelves, language filter
 *   (Arabic included);
 * - **Search**: title / author across the LibriVox collection, most
 *   downloaded first;
 * - **Library**: saved books, with in-progress books first;
 * - **Book detail** (`?book=`): cover, author, narrator, description,
 *   chapter list with titles + durations, jump-to, resume where you
 *   left off, save, download chapters or the whole book.
 *
 * Chapters play through the normal player (`chapterToTrack`): speed,
 * queue, sleep timer and downloads all come from the podcast
 * machinery, and the badge reads "Audiobook" because the file comes
 * from archive.org, never from a Carmen server.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { Button, Container, IconButton, Spinner } from '../components/ui';
import {
  CheckIcon,
  DownloadIcon,
  PauseIcon,
  PlayArrowIcon,
} from '../components/icons';
import { isDownloaded } from '../offline/source';
import { usePlayhead, usePlayer } from '../player/PlayerContext';
import { useDownloads } from '../hooks';
import { formatDuration, getEpisodeProgressSync, type PodcastEpisode } from '../services/podcasts';
import {
  GENRES,
  LANGUAGES,
  bookProgress,
  bookResume,
  chapterToTrack,
  downloadBook,
  downloadChapter,
  fetchAudiobookPage,
  fetchAudiobooksByGenre,
  fetchAudiobooksByLanguage,
  fetchPopularAudiobooks,
  getCachedPage,
  getSavedBooks,
  isBookFinished,
  isBookSaved,
  isChapterFinishedSync,
  saveBook,
  searchAudiobooks,
  setCachedPage,
  unsaveBook,
  type Audiobook,
  type AudiobookPage,
  type AudiobookSaved,
} from '../services/audiobooks';

const TITLE_CLS = 'm-0 text-xl font-extrabold leading-[1.6] tracking-[-0.02em]';

function BookCard({
  book,
  progress,
  onOpen,
}: {
  book: Audiobook;
  progress?: number | null;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="w-full rounded-2xl border border-line bg-surface/60 p-3 text-left hover:border-accent"
    >
      <div className="flex items-start gap-3">
        {book.thumbnail ? (
          <img
            src={book.thumbnail}
            alt=""
            className="size-16 shrink-0 rounded-xl object-cover"
            loading="lazy"
          />
        ) : (
          <div className="size-16 shrink-0 rounded-xl bg-surface-muted" aria-hidden />
        )}
        <div className="min-w-0 flex-1">
          <span className="block truncate text-sm font-bold">{book.title}</span>
          <span className="block truncate text-xs text-muted">
            {book.author || 'Unknown author'}
            {book.durationSecs ? ` · ${formatDuration(book.durationSecs)}` : ''}
            {book.chapterCount ? ` · ${book.chapterCount} chapters` : ''}
          </span>
          {book.language ? (
            <span className="block truncate text-xs text-muted">{book.language}</span>
          ) : null}
          {progress !== undefined && progress !== null && progress > 0 ? (
            <span className="mt-1.5 block h-1 overflow-hidden rounded-full bg-surface-muted">
              <span
                className="block h-full rounded-full bg-accent"
                style={{ width: `${Math.min(100, progress * 100)}%` }}
              />
            </span>
          ) : null}
        </div>
      </div>
    </button>
  );
}

function ChapterRow({
  chapter,
  index,
  isCurrent,
  onPlayAt,
}: {
  chapter: PodcastEpisode;
  index: number;
  isCurrent: boolean;
  onPlayAt: (chapter: PodcastEpisode, seconds?: number) => void;
}) {
  const player = usePlayer();
  const { jobs } = useDownloads();
  const [downloaded, setDownloaded] = useState(() => isDownloaded(chapter.id));
  const progress = getEpisodeProgressSync(chapter.id);
  const finished = isChapterFinishedSync(chapter.id);
  const job = jobs[chapter.id];
  const jobRunning = job?.status === 'running';

  const handleDownload = () => {
    void downloadChapter(chapter).then(() => setDownloaded(true));
  };

  return (
    <li className="flex items-center gap-3 py-2">
      <span className="w-7 shrink-0 text-center font-mono text-xs text-muted">
        {index + 1}
      </span>
      <button
        type="button"
        onClick={() => onPlayAt(chapter)}
        className="min-w-0 flex-1 text-left"
      >
        <span className="block truncate text-sm font-bold hover:underline">
          {chapter.title}
        </span>
        <span className="block text-xs text-muted">
          {chapter.durationSecs ? formatDuration(chapter.durationSecs) : ''}
          {finished ? ' · ✓ Played' : ''}
          {progress && !finished && progress.positionSecs > 10
            ? ` · Resume from ${formatDuration(progress.positionSecs)}`
            : ''}
        </span>
        {progress && !finished && progress.positionSecs > 0 ? (
          <span className="mt-1 block h-1 overflow-hidden rounded-full bg-surface-muted">
            <span
              className="block h-full rounded-full bg-accent"
              style={{
                width: `${Math.min(
                  100,
                  progress.durationSecs
                    ? (progress.positionSecs / progress.durationSecs) * 100
                    : 0,
                )}%`,
              }}
            />
          </span>
        ) : null}
      </button>
      <IconButton
        aria-label={isCurrent && player.isPlaying ? 'Pause chapter' : 'Play chapter'}
        onClick={() => {
          if (isCurrent) player.togglePlay();
          else onPlayAt(chapter);
        }}
      >
        {isCurrent && player.isPlaying ? <PauseIcon /> : <PlayArrowIcon />}
      </IconButton>
      <IconButton
        aria-label={downloaded ? 'Chapter downloaded' : 'Download chapter'}
        onClick={handleDownload}
        disabled={downloaded || jobRunning}
      >
        {downloaded ? <CheckIcon /> : <DownloadIcon />}
      </IconButton>
      {jobRunning ? (
        <span className="shrink-0 text-[11px] text-muted">
          {Math.round((job?.progress ?? 0) * 100)}%
        </span>
      ) : null}
    </li>
  );
}

export default function AudiobooksPage() {
  const player = usePlayer();
  const playhead = usePlayhead();
  const [searchParams, setSearchParams] = useSearchParams();
  const bookParam = searchParams.get('book');

  const [tab, setTab] = useState<'browse' | 'search' | 'library'>('browse');
  const [popular, setPopular] = useState<Audiobook[]>([]);
  const [popularLoading, setPopularLoading] = useState(true);
  const [popularError, setPopularError] = useState<string | null>(null);

  const [genre, setGenre] = useState<string | null>(null);
  const [genreBooks, setGenreBooks] = useState<Audiobook[]>([]);
  const [genreLoading, setGenreLoading] = useState(false);
  const [genrePage, setGenrePage] = useState(1);
  const [genreHasMore, setGenreHasMore] = useState(true);
  const [language, setLanguage] = useState<string | null>(null);
  const [languageBooks, setLanguageBooks] = useState<Audiobook[]>([]);
  const [languageLoading, setLanguageLoading] = useState(false);

  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [found, setFound] = useState<Audiobook[]>([]);

  const [saved, setSaved] = useState<AudiobookSaved[]>([]);
  const [savedProgress, setSavedProgress] = useState<Record<string, number | null>>({});

  const [bookPage, setBookPage] = useState<AudiobookPage | null>(null);
  const [bookLoading, setBookLoading] = useState(false);
  const [bookError, setBookError] = useState<string | null>(null);
  const [bookSaved, setBookSaved] = useState(false);
  const [downloadingBook, setDownloadingBook] = useState(false);

  const [pendingSeek, setPendingSeek] = useState<{ chapterId: string; seconds: number } | null>(
    null,
  );

  // Popular shelf, once.
  useEffect(() => {
    let alive = true;
    setPopularLoading(true);
    void fetchPopularAudiobooks()
      .then((books) => {
        if (alive) setPopular(books);
      })
      .catch((cause: Error) => {
        if (alive) setPopularError(cause?.message ?? 'Could not load audiobooks');
      })
      .finally(() => {
        if (alive) setPopularLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  // Saved books, refreshed whenever the Library tab opens.
  const loadSaved = useCallback(async () => {
    const list = await getSavedBooks();
    setSaved(list);
    const progress: Record<string, number | null> = {};
    for (const entry of list) {
      const cached = await getCachedPage(entry.id);
      progress[entry.id] = cached ? bookProgress(cached) : null;
    }
    setSavedProgress(progress);
  }, []);

  useEffect(() => {
    if (tab === 'library') void loadSaved();
  }, [tab, loadSaved]);

  // Book detail for ?book=… — cached page paints instantly, then a
  // fresh fetch replaces it (narrator / genres come from LibriVox).
  useEffect(() => {
    if (!bookParam) {
      setBookPage(null);
      setBookError(null);
      return;
    }
    let alive = true;
    setBookLoading(true);
    setBookError(null);
    setBookSaved(isBookSaved(bookParam));
    void (async () => {
      try {
        const cached = await getCachedPage(bookParam);
        if (cached && alive) {
          cached.resume = bookResume(cached);
          setBookPage(cached);
          setBookLoading(false);
        }
        const fresh = await fetchAudiobookPage(bookParam);
        if (!alive) return;
        fresh.resume = bookResume(fresh);
        fresh.book.progress = bookProgress(fresh);
        fresh.book.saved = isBookSaved(bookParam);
        await setCachedPage(fresh);
        setBookPage(fresh);
      } catch (cause) {
        if (!alive) return;
        setBookError((cause as Error)?.message ?? 'Could not load this audiobook');
      } finally {
        if (alive) setBookLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [bookParam]);

  // A chapter / resume tap plays the chapter, then seeks once its duration is known.
  useEffect(() => {
    if (!pendingSeek) return;
    if (player.current?.videoId !== pendingSeek.chapterId) return;
    if (playhead.duration <= 0) return;
    player.seek(pendingSeek.seconds);
    setPendingSeek(null);
  }, [pendingSeek, player, playhead.duration]);

  const openBook = useCallback(
    (bookId: string) => setSearchParams({ book: bookId }),
    [setSearchParams],
  );

  const playChapter = useCallback(
    (chapter: PodcastEpisode, seconds?: number, context?: PodcastEpisode[]) => {
      if (!bookPage) return;
      const list = context ?? bookPage.chapters;
      player.playTrack(chapterToTrack(chapter), list.map(chapterToTrack));
      if (typeof seconds === 'number' && seconds > 0) {
        setPendingSeek({ chapterId: chapter.id, seconds });
      }
    },
    [player, bookPage],
  );

  const playResume = useCallback(() => {
    if (!bookPage) return;
    const resume = bookResume(bookPage);
    if (resume) playChapter(resume.chapter, resume.positionSecs);
    else if (bookPage.chapters[0]) playChapter(bookPage.chapters[0]);
  }, [bookPage, playChapter]);

  const runSearch = useCallback(async () => {
    const term = query.trim();
    if (!term) return;
    setSearching(true);
    setSearchError(null);
    try {
      setFound(await searchAudiobooks(term));
    } catch (cause) {
      setSearchError((cause as Error)?.message ?? 'Search failed');
    } finally {
      setSearching(false);
    }
  }, [query]);

  const loadGenre = useCallback(
    async (nextGenre: string, nextPage: number) => {
      setGenreLoading(true);
      try {
        const books = await fetchAudiobooksByGenre(nextGenre, nextPage);
        setGenreBooks((current) => (nextPage === 1 ? books : [...current, ...books]));
        setGenreHasMore(books.length >= 60);
        setGenrePage(nextPage);
      } catch {
        if (nextPage === 1) setGenreBooks([]);
        setGenreHasMore(false);
      } finally {
        setGenreLoading(false);
      }
    },
    [],
  );

  const pickGenre = useCallback(
    (next: string | null) => {
      setGenre(next);
      setGenreBooks([]);
      setGenreHasMore(true);
      if (next) void loadGenre(next, 1);
    },
    [loadGenre],
  );

  const pickLanguage = useCallback(async (code: string | null) => {
    setLanguage(code);
    setLanguageBooks([]);
    if (!code) return;
    setLanguageLoading(true);
    try {
      setLanguageBooks(await fetchAudiobooksByLanguage(code));
    } catch {
      setLanguageBooks([]);
    } finally {
      setLanguageLoading(false);
    }
  }, []);

  const handleSaveToggle = useCallback(async () => {
    if (!bookPage) return;
    if (bookSaved) {
      await unsaveBook(bookPage.book.id);
      setBookSaved(false);
    } else {
      await saveBook(bookPage.book);
      setBookSaved(true);
    }
    void loadSaved();
  }, [bookPage, bookSaved, loadSaved]);

  const handleDownloadBook = useCallback(async () => {
    if (!bookPage || downloadingBook) return;
    setDownloadingBook(true);
    try {
      await downloadBook(bookPage);
    } finally {
      setDownloadingBook(false);
    }
  }, [bookPage, downloadingBook]);

  const inProgressSaved = useMemo(
    () =>
      saved.filter(
        (entry) => (savedProgress[entry.id] ?? null) !== null && (savedProgress[entry.id] ?? 0) < 1,
      ),
    [saved, savedProgress],
  );

  const resume = bookPage?.resume ?? (bookPage ? bookResume(bookPage) : null);
  const finished = bookPage ? isBookFinished(bookPage) : false;
  const bookFraction = bookPage ? bookProgress(bookPage) : null;

  return (
    <Container>
      <div className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h1 className={TITLE_CLS}>Audiobooks</h1>
          <p className="mt-1 text-sm text-muted">
            كتب صوتية — free public-domain audiobooks from LibriVox, with chapters and resume.
          </p>
        </div>
      </div>

      {bookParam && bookPage ? (
        <>
          <div className="mb-4">
            <Button
              variant="text"
              onClick={() => {
                setSearchParams({});
                setTab('browse');
              }}
            >
              ← All audiobooks
            </Button>
            <div className="mt-2 flex items-start gap-4 rounded-2xl border border-line bg-surface/60 p-4">
              {bookPage.book.thumbnail ? (
                <img
                  src={bookPage.book.thumbnail}
                  alt=""
                  className="size-28 shrink-0 rounded-2xl object-cover"
                />
              ) : null}
              <div className="min-w-0 flex-1">
                <h2 className="text-lg font-extrabold">{bookPage.book.title}</h2>
                <p className="text-sm text-muted">{bookPage.book.author}</p>
                {bookPage.book.narrator ? (
                  <p className="text-sm text-muted">
                    Narrated by {bookPage.book.narrator}
                  </p>
                ) : null}
                <p className="mt-1 text-xs text-muted">
                  {bookPage.book.language ?? ''}
                  {bookPage.book.genres.length ? ` · ${bookPage.book.genres.join(', ')}` : ''}
                  {bookPage.book.durationSecs
                    ? ` · ${formatDuration(bookPage.book.durationSecs)}`
                    : ''}
                  {` · ${bookPage.chapters.length} chapters`}
                </p>
                {bookPage.book.description ? (
                  <p className="mt-2 line-clamp-4 text-sm leading-relaxed text-muted">
                    {bookPage.book.description}
                  </p>
                ) : null}
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button onClick={playResume}>
                    {finished
                      ? 'Listen again'
                      : resume && resume.positionSecs > 10
                        ? `Resume from ${formatDuration(resume.positionSecs)}`
                        : 'Play book'}
                  </Button>
                  <Button variant="text" onClick={() => void handleSaveToggle()}>
                    {bookSaved ? 'Saved ✓ — Remove' : 'Save to library'}
                  </Button>
                  <Button
                    variant="text"
                    onClick={() => void handleDownloadBook()}
                    disabled={downloadingBook}
                  >
                    {downloadingBook ? 'Downloading book…' : 'Download book'}
                  </Button>
                </div>
                {bookFraction !== null && bookFraction > 0 ? (
                  <div className="mt-3 h-1 overflow-hidden rounded-full bg-surface-muted">
                    <div
                      className="h-full rounded-full bg-accent"
                      style={{ width: `${Math.min(100, bookFraction * 100)}%` }}
                    />
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          {bookLoading ? (
            <p className="text-xs text-muted">Refreshing chapters…</p>
          ) : null}
          <h3 className="mb-1 text-sm font-bold">Chapters</h3>
          <ul className="divide-y divide-line rounded-2xl border border-line bg-surface/60 px-3">
            {bookPage.chapters.map((chapter, index) => (
              <ChapterRow
                key={chapter.id}
                chapter={chapter}
                index={index}
                isCurrent={player.current?.videoId === chapter.id}
                onPlayAt={(c, seconds) => playChapter(c, seconds)}
              />
            ))}
          </ul>
        </>
      ) : (
        <>
          {bookLoading ? (
            <div className="flex justify-center py-10">
              <Spinner />
            </div>
          ) : null}
          {bookError ? <p className="text-sm text-red-500">{bookError}</p> : null}
          {!bookLoading && !bookError && bookParam ? (
            <p className="py-8 text-center text-sm text-muted">
              This audiobook has no playable chapters.
            </p>
          ) : null}

          {!bookParam ? (
            <>
              <div className="mb-4 flex gap-2" role="tablist" aria-label="Audiobook sections">
                <Button
                  variant={tab === 'browse' ? 'contained' : 'text'}
                  onClick={() => setTab('browse')}
                >
                  Browse
                </Button>
                <Button
                  variant={tab === 'search' ? 'contained' : 'text'}
                  onClick={() => setTab('search')}
                >
                  Search
                </Button>
                <Button
                  variant={tab === 'library' ? 'contained' : 'text'}
                  onClick={() => setTab('library')}
                >
                  Library ({saved.length})
                </Button>
              </div>

              {tab === 'browse' ? (
                <>
                  <div className="mb-3 flex flex-wrap gap-2" aria-label="Browse by language">
                    <Button
                      variant={language === null ? 'contained' : 'text'}
                      onClick={() => void pickLanguage(null)}
                    >
                      All languages
                    </Button>
                    {LANGUAGES.map(([code, label]) => (
                      <Button
                        key={code}
                        variant={language === code ? 'contained' : 'text'}
                        onClick={() => void pickLanguage(code)}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>

                  {language ? (
                    <>
                      {languageLoading ? (
                        <div className="flex justify-center py-8">
                          <Spinner />
                        </div>
                      ) : languageBooks.length ? (
                        <div className="flex flex-col gap-2">
                          {languageBooks.map((book) => (
                            <BookCard
                              key={book.id}
                              book={book}
                              onOpen={() => openBook(book.id)}
                            />
                          ))}
                        </div>
                      ) : (
                        <p className="py-6 text-center text-sm text-muted">
                          No audiobooks in this language yet.
                        </p>
                      )}
                    </>
                  ) : (
                    <>
                      <div className="mb-3 flex flex-wrap gap-2" aria-label="Browse by genre">
                        <Button
                          variant={genre === null ? 'contained' : 'text'}
                          onClick={() => pickGenre(null)}
                        >
                          Popular
                        </Button>
                        {GENRES.map(([subject, label]) => (
                          <Button
                            key={subject}
                            variant={genre === subject ? 'contained' : 'text'}
                            onClick={() => pickGenre(subject)}
                          >
                            {label}
                          </Button>
                        ))}
                      </div>

                      {genre ? (
                        <>
                          <div className="flex flex-col gap-2">
                            {genreBooks.map((book) => (
                              <BookCard
                                key={book.id}
                                book={book}
                                onOpen={() => openBook(book.id)}
                              />
                            ))}
                          </div>
                          {genreLoading ? (
                            <div className="flex justify-center py-6">
                              <Spinner />
                            </div>
                          ) : null}
                          {genreHasMore && genreBooks.length > 0 ? (
                            <div className="mt-3 flex justify-center">
                              <Button
                                variant="text"
                                onClick={() => void loadGenre(genre, genrePage + 1)}
                                disabled={genreLoading}
                              >
                                Load more
                              </Button>
                            </div>
                          ) : null}
                          {!genreLoading && !genreBooks.length ? (
                            <p className="py-6 text-center text-sm text-muted">
                              No books in this genre yet.
                            </p>
                          ) : null}
                        </>
                      ) : (
                        <>
                          {popularError ? (
                            <p className="text-sm text-red-500">{popularError}</p>
                          ) : null}
                          {popularLoading && !popular.length ? (
                            <div className="flex justify-center py-10">
                              <Spinner />
                            </div>
                          ) : null}
                          <div className="flex flex-col gap-2">
                            {popular.map((book) => (
                              <BookCard
                                key={book.id}
                                book={book}
                                onOpen={() => openBook(book.id)}
                              />
                            ))}
                          </div>
                        </>
                      )}
                    </>
                  )}
                </>
              ) : null}

              {tab === 'search' ? (
                <>
                  <form
                    className="mb-3 flex gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void runSearch();
                    }}
                  >
                    <input
                      type="search"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="Search by title or author…"
                      aria-label="Search audiobooks"
                      className="min-w-0 flex-1 rounded-full border border-line bg-surface px-4 py-2 text-sm outline-none focus:border-accent"
                    />
                    <Button type="submit" disabled={searching || !query.trim()}>
                      Search
                    </Button>
                  </form>
                  {searching ? (
                    <div className="flex justify-center py-8">
                      <Spinner />
                    </div>
                  ) : null}
                  {searchError ? <p className="text-sm text-red-500">{searchError}</p> : null}
                  <div className="flex flex-col gap-2">
                    {found.map((book) => (
                      <BookCard key={book.id} book={book} onOpen={() => openBook(book.id)} />
                    ))}
                  </div>
                  {!searching && !searchError && !found.length ? (
                    <p className="py-6 text-center text-sm text-muted">
                      Search LibriVox by book title or author — no account, no key.
                    </p>
                  ) : null}
                </>
              ) : null}

              {tab === 'library' ? (
                <>
                  {inProgressSaved.length > 0 ? (
                    <>
                      <h3 className="mb-2 text-sm font-bold">Continue listening</h3>
                      <div className="mb-4 flex flex-col gap-2">
                        {inProgressSaved.map((entry) => (
                          <BookCard
                            key={entry.id}
                            book={{
                              id: entry.id,
                              title: entry.title,
                              author: entry.author,
                              narrator: null,
                              description: null,
                              thumbnail: entry.thumbnail,
                              durationSecs: null,
                              chapterCount: null,
                              language: null,
                              genres: [],
                              librivoxId: null,
                              librivoxUrl: null,
                              saved: true,
                              progress: savedProgress[entry.id] ?? null,
                            }}
                            progress={savedProgress[entry.id] ?? null}
                            onOpen={() => openBook(entry.id)}
                          />
                        ))}
                      </div>
                    </>
                  ) : null}
                  <h3 className="mb-2 text-sm font-bold">Your audiobooks</h3>
                  {saved.length ? (
                    <div className="flex flex-col gap-2">
                      {saved.map((entry) => (
                        <BookCard
                          key={entry.id}
                          book={{
                            id: entry.id,
                            title: entry.title,
                            author: entry.author,
                            narrator: null,
                            description: null,
                            thumbnail: entry.thumbnail,
                            durationSecs: null,
                            chapterCount: null,
                            language: null,
                            genres: [],
                            librivoxId: null,
                            librivoxUrl: null,
                            saved: true,
                            progress: savedProgress[entry.id] ?? null,
                          }}
                          progress={savedProgress[entry.id] ?? null}
                          onOpen={() => openBook(entry.id)}
                        />
                      ))}
                    </div>
                  ) : (
                    <div className="rounded-2xl border border-line bg-surface/60 p-6 text-center">
                      <p className="font-bold">No audiobooks yet</p>
                      <p className="mt-1 text-sm text-muted">
                        Browse or search, open a book and save it — it will
                        wait for you here, with your place kept.
                      </p>
                      <div className="mt-4">
                        <Button onClick={() => setTab('browse')}>
                          Browse audiobooks
                        </Button>
                      </div>
                    </div>
                  )}
                </>
              ) : null}
            </>
          ) : null}
        </>
      )}
    </Container>
  );
}
