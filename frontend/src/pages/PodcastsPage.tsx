/**
 * Podcasts page — full podcast support (Phase 3, Spotless stream E):
 *
 * - **Following**: new episodes from followed shows, newest first
 *   (conditional-GET refresh, cached episodes paint instantly);
 * - **Search**: the keyless Apple Podcasts directory (shows + episodes)
 *   and add-by-RSS-URL for any feed;
 * - **Show detail** (`?feed=`): follow/unfollow, episode list with
 *   resume positions, played marks, downloads and chapters;
 * - **OPML**: import / export subscriptions.
 *
 * Episodes play through the normal player (`episodeToTrack`): speed,
 * queue, sleep timer and crossfade-skip all come from Phase 2, and the
 * badge reads "Podcast" because the audio comes from the publisher's
 * feed, not from any Carmen server. Video episodes also get an inline
 * `<video>` player in the expanded episode.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { Button, Container, IconButton, Spinner } from '../components/ui';
import {
  CheckIcon,
  DownloadIcon,
  PauseIcon,
  PlayArrowIcon,
  RefreshIcon,
} from '../components/icons';
import { downloadedVideoIds } from '../offline/source';
import { usePlayhead, usePlayer } from '../player/PlayerContext';
import { useDownloads } from '../hooks';
import {
  cleanChapters,
  downloadEpisode,
  episodeToTrack,
  fetchFeed,
  fetchJsonChapters,
  followShow,
  followsToOpml,
  formatDuration,
  formatEpisodeDate,
  getCachedEpisodes,
  getEpisodeProgressSync,
  getFollows,
  importOpml,
  parseDescriptionChapters,
  refreshFollowedFeeds,
  searchEpisodes,
  searchShows,
  unfollowShow,
  type PodcastChapter,
  type PodcastEpisode,
  type PodcastFollow,
  type PodcastShow,
} from '../services/podcasts';

const TITLE_CLS = 'm-0 text-xl font-extrabold leading-[1.6] tracking-[-0.02em]';

function EpisodeRow({
  episode,
  expanded,
  onToggleExpand,
  onPlayAt,
}: {
  episode: PodcastEpisode;
  expanded: boolean;
  onToggleExpand: () => void;
  onPlayAt: (episode: PodcastEpisode, seconds?: number) => void;
}) {
  const player = usePlayer();
  const { jobs } = useDownloads();
  const [downloaded, setDownloaded] = useState(() =>
    downloadedVideoIds().includes(episode.id),
  );
  const [chapters, setChapters] = useState<PodcastChapter[] | null>(null);
  const [chaptersLoading, setChaptersLoading] = useState(false);

  const isCurrent = player.current?.videoId === episode.id;
  const job = jobs[episode.id];
  const jobRunning = job?.status === 'running';
  const progress = getEpisodeProgressSync(episode.id);
  const finished = progress?.played || false;

  useEffect(() => {
    if (!expanded) return;
    let alive = true;
    setChaptersLoading(true);
    const load = async () => {
      let list: PodcastChapter[] = [];
      if (episode.chaptersUrl) {
        list = await fetchJsonChapters(episode.chaptersUrl);
      }
      if (!list.length) list = parseDescriptionChapters(episode.description);
      if (!alive) return;
      setChapters(cleanChapters(list, episode.durationSecs));
      setChaptersLoading(false);
    };
    void load();
    return () => {
      alive = false;
    };
  }, [expanded, episode]);

  const handleDownload = () => {
    void downloadEpisode(episode).then(() => setDownloaded(true));
  };

  return (
    <article className="rounded-2xl border border-line bg-surface/60 p-3">
      <div className="flex items-start gap-3">
        {episode.thumbnail ? (
          <img
            src={episode.thumbnail}
            alt=""
            className="size-14 shrink-0 rounded-xl object-cover"
            loading="lazy"
          />
        ) : (
          <div className="size-14 shrink-0 rounded-xl bg-surface-muted" aria-hidden />
        )}
        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={onToggleExpand}
            className="block w-full truncate text-left text-sm font-bold hover:underline"
          >
            {episode.title}
          </button>
          <p className="mt-0.5 truncate text-xs text-muted">
            {episode.showTitle}
            {episode.publishedAt ? ` · ${formatEpisodeDate(episode.publishedAt)}` : ''}
            {episode.durationSecs ? ` · ${formatDuration(episode.durationSecs)}` : ''}
            {episode.isVideo ? ' · Video' : ''}
          </p>
          {progress && !finished && progress.positionSecs > 0 ? (
            <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-surface-muted">
              <div
                className="h-full rounded-full bg-accent"
                style={{
                  width: `${Math.min(
                    100,
                    progress.durationSecs
                      ? (progress.positionSecs / progress.durationSecs) * 100
                      : 0,
                  )}%`,
                }}
              />
            </div>
          ) : null}
          {finished ? (
            <p className="mt-1 text-[11px] font-semibold text-accent">✓ Played</p>
          ) : progress && progress.positionSecs > 10 ? (
            <p className="mt-1 text-[11px] text-muted">
              Resume from {formatDuration(progress.positionSecs)}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <IconButton
            aria-label={isCurrent && player.isPlaying ? 'Pause episode' : 'Play episode'}
            onClick={() => {
              if (isCurrent) player.togglePlay();
              else onPlayAt(episode);
            }}
          >
            {isCurrent && player.isPlaying ? <PauseIcon /> : <PlayArrowIcon />}
          </IconButton>
          <IconButton
            aria-label={downloaded ? 'Episode downloaded' : 'Download episode'}
            onClick={handleDownload}
            disabled={downloaded || jobRunning}
          >
            {downloaded ? <CheckIcon /> : <DownloadIcon />}
          </IconButton>
        </div>
      </div>

      {jobRunning ? (
        <p className="mt-2 text-[11px] text-muted">
          Downloading… {Math.round((job?.progress ?? 0) * 100)}%
        </p>
      ) : null}
      {job?.status === 'error' ? (
        <p className="mt-2 text-[11px] text-red-500">{job.error ?? 'Download failed'}</p>
      ) : null}

      {expanded ? (
        <div className="mt-3 border-t border-line pt-3">
          {episode.isVideo ? (
            <video
              controls
              preload="metadata"
              src={episode.enclosureUrl}
              className="mb-3 aspect-video w-full rounded-xl bg-black"
              onPlay={() => {
                if (player.isPlaying) player.togglePlay();
              }}
            />
          ) : null}
          {episode.description ? (
            <p className="whitespace-pre-wrap text-sm leading-relaxed text-muted">
              {episode.description.slice(0, 1200)}
              {episode.description.length > 1200 ? '…' : ''}
            </p>
          ) : null}
          <div className="mt-3">
            <h4 className="text-sm font-bold">Chapters</h4>
            {chaptersLoading ? (
              <p className="mt-1 text-xs text-muted">Loading chapters…</p>
            ) : chapters && chapters.length ? (
              <ul className="mt-1 divide-y divide-line">
                {chapters.map((chapter) => (
                  <li key={`${chapter.startSecs}-${chapter.title}`}>
                    <button
                      type="button"
                      onClick={() => onPlayAt(episode, chapter.startSecs)}
                      className="flex w-full items-center gap-3 py-2 text-left text-sm hover:underline"
                    >
                      <span className="w-14 shrink-0 font-mono text-xs text-accent">
                        {chapter.startLabel}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{chapter.title}</span>
                      <span className="shrink-0 text-xs text-muted">
                        {chapter.durationLabel}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-1 text-xs text-muted">
                No chapters for this episode — the feed does not provide any.
              </p>
            )}
          </div>
          <div className="mt-3 flex gap-2">
            <Button
             
              onClick={() =>
                onPlayAt(
                  episode,
                  progress && !finished ? progress.positionSecs : undefined,
                )
              }
            >
              {progress && !finished && progress.positionSecs > 10
                ? `Resume from ${formatDuration(progress.positionSecs)}`
                : 'Play episode'}
            </Button>
          </div>
        </div>
      ) : null}
    </article>
  );
}

export default function PodcastsPage() {
  const player = usePlayer();
  const playhead = usePlayhead();
  const [searchParams, setSearchParams] = useSearchParams();
  const feedParam = searchParams.get('feed');

  const [tab, setTab] = useState<'following' | 'search'>('following');
  const [follows, setFollows] = useState<PodcastFollow[]>([]);
  const [feedEpisodes, setFeedEpisodes] = useState<PodcastEpisode[]>([]);
  const [feedLoading, setFeedLoading] = useState(true);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [query, setQuery] = useState('');
  const [rssUrl, setRssUrl] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [foundShows, setFoundShows] = useState<PodcastShow[]>([]);
  const [foundEpisodes, setFoundEpisodes] = useState<PodcastEpisode[]>([]);

  const [show, setShow] = useState<PodcastShow | null>(null);
  const [showEpisodes, setShowEpisodes] = useState<PodcastEpisode[]>([]);
  const [showLoading, setShowLoading] = useState(false);
  const [showError, setShowError] = useState<string | null>(null);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [pendingSeek, setPendingSeek] = useState<{ episodeId: string; seconds: number } | null>(
    null,
  );
  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadFollows = useCallback(async () => {
    const list = await getFollows();
    setFollows(list);
    return list;
  }, []);

  // Following feed: cached episodes paint instantly, then a refresh
  // runs in the background and replaces them with fresh ones.
  const loadFeed = useCallback(async (withRefresh: boolean) => {
    setFeedLoading(true);
    setFeedError(null);
    try {
      const list = await loadFollows();
      const cached: PodcastEpisode[] = [];
      for (const follow of list) {
        const episodes = await getCachedEpisodes(follow.feedUrl);
        if (episodes) cached.push(...episodes);
      }
      cached.sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0));
      setFeedEpisodes(cached);
      if (withRefresh && list.length) {
        setRefreshing(true);
        const fresh = await refreshFollowedFeeds();
        setFeedEpisodes(fresh);
      }
    } catch (cause) {
      setFeedError((cause as Error)?.message ?? 'Could not load the podcast feed');
    } finally {
      setFeedLoading(false);
      setRefreshing(false);
    }
  }, [loadFollows]);

  useEffect(() => {
    if (feedParam) return;
    void loadFeed(true);
  }, [feedParam, loadFeed]);

  // Show detail for ?feed=…
  useEffect(() => {
    if (!feedParam) {
      setShow(null);
      setShowEpisodes([]);
      return;
    }
    let alive = true;
    setShowLoading(true);
    setShowError(null);
    void (async () => {
      try {
        const cached = await getCachedEpisodes(feedParam);
        if (cached?.length && alive) {
          setShowEpisodes(cached);
        }
        const fetched = await fetchFeed(feedParam);
        if (!alive || !fetched) return;
        setShow(fetched.show);
        setShowEpisodes(fetched.episodes);
      } catch (cause) {
        if (!alive) return;
        setShowError((cause as Error)?.message ?? 'Could not load this feed');
        if (!showEpisodes.length) setShowEpisodes([]);
      } finally {
        if (alive) setShowLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feedParam]);

  // A chapter tap plays the episode, then seeks once its duration is known.
  useEffect(() => {
    if (!pendingSeek) return;
    if (player.current?.videoId !== pendingSeek.episodeId) return;
    if (playhead.duration <= 0) return;
    player.seek(pendingSeek.seconds);
    setPendingSeek(null);
  }, [pendingSeek, player, playhead.duration]);

  const playEpisode = useCallback(
    (episode: PodcastEpisode, seconds?: number, context?: PodcastEpisode[]) => {
      const track = episodeToTrack(episode);
      const list = (context ?? feedEpisodes).map(episodeToTrack);
      player.playTrack(track, list.length ? list : [track]);
      if (typeof seconds === 'number') {
        setPendingSeek({ episodeId: episode.id, seconds });
      }
    },
    [player, feedEpisodes],
  );

  const runSearch = useCallback(async () => {
    const term = query.trim();
    if (!term) return;
    setSearching(true);
    setSearchError(null);
    try {
      const [shows, episodes] = await Promise.all([
        searchShows(term),
        searchEpisodes(term),
      ]);
      setFoundShows(shows);
      setFoundEpisodes(episodes);
    } catch (cause) {
      setSearchError((cause as Error)?.message ?? 'Search failed');
    } finally {
      setSearching(false);
    }
  }, [query]);

  const addByUrl = useCallback(async () => {
    const url = rssUrl.trim();
    if (!url.startsWith('http')) {
      setSearchError('Paste a full feed URL starting with http(s)://');
      return;
    }
    setSearching(true);
    setSearchError(null);
    try {
      const fetched = await fetchFeed(url);
      if (!fetched) throw new Error('Feed did not answer');
      setSearchParams({ feed: url });
      setTab('following');
    } catch (cause) {
      setSearchError((cause as Error)?.message ?? 'Could not load this feed');
    } finally {
      setSearching(false);
    }
  }, [rssUrl, setSearchParams]);

  const handleFollow = useCallback(async () => {
    if (!show) return;
    await followShow(show);
    await loadFollows();
    void loadFeed(true);
  }, [show, loadFollows, loadFeed]);

  const handleUnfollow = useCallback(async () => {
    if (!show) return;
    await unfollowShow(show.feedUrl);
    await loadFollows();
    void loadFeed(true);
  }, [show, loadFollows, loadFeed]);

  const handleOpmlImport = useCallback(
    async (file: File) => {
      try {
        const text = await file.text();
        const entries = importOpml(text);
        if (!entries.length) {
          setFeedError('No podcast feeds found in that OPML file.');
          return;
        }
        for (const entry of entries) {
          await followShow({
            id: entry.feedUrl,
            title: entry.title,
            author: '',
            description: null,
            thumbnail: null,
            feedUrl: entry.feedUrl,
            itunesId: null,
            episodeCount: null,
            serial: false,
          });
        }
        await loadFeed(true);
      } catch {
        setFeedError('Could not read that OPML file.');
      }
    },
    [loadFeed],
  );

  const handleOpmlExport = useCallback(() => {
    const xml = followsToOpml(follows);
    const blob = new Blob([xml], { type: 'text/x-opml' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'carmen-podcasts.opml';
    anchor.click();
    URL.revokeObjectURL(url);
  }, [follows]);

  const isFollowing = useMemo(
    () => (feedParam ? follows.some((follow) => follow.feedUrl === feedParam) : false),
    [follows, feedParam],
  );

  return (
    <Container>
      <div className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h1 className={TITLE_CLS}>Podcasts</h1>
          <p className="mt-1 text-sm text-muted">
            بودكاست — shows and episodes from publisher feeds, playable offline.
          </p>
        </div>
        {tab === 'following' && !feedParam ? (
          <div className="flex shrink-0 gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".opml,.xml"
              className="hidden"
              aria-label="Import OPML file"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void handleOpmlImport(file);
                event.target.value = '';
              }}
            />
            <Button variant="text" onClick={() => fileInputRef.current?.click()}>
              Import OPML
            </Button>
            <Button variant="text" onClick={handleOpmlExport}>
              Export OPML
            </Button>
            <IconButton aria-label="Refresh followed feeds" onClick={() => void loadFeed(true)}>
              <RefreshIcon />
            </IconButton>
          </div>
        ) : null}
      </div>

      {feedParam && show ? (
        <div className="mb-4">
          <Button
           
            variant="text"
            onClick={() => {
              setSearchParams({});
              setTab('following');
            }}
          >
            ← All podcasts
          </Button>
          <div className="mt-2 flex items-start gap-4 rounded-2xl border border-line bg-surface/60 p-4">
            {show.thumbnail ? (
              <img src={show.thumbnail} alt="" className="size-24 rounded-2xl object-cover" />
            ) : null}
            <div className="min-w-0 flex-1">
              <h2 className="text-lg font-extrabold">{show.title}</h2>
              <p className="text-sm text-muted">{show.author}</p>
              {show.description ? (
                <p className="mt-1 line-clamp-3 text-sm text-muted">{show.description}</p>
              ) : null}
              <div className="mt-3">
                {isFollowing ? (
                  <Button variant="text" onClick={() => void handleUnfollow()}>
                    Following ✓ — Unfollow
                  </Button>
                ) : (
                  <Button onClick={() => void handleFollow()}>
                    Follow
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {feedParam ? (
        <>
          {showLoading && !showEpisodes.length ? (
            <div className="flex justify-center py-10">
              <Spinner />
            </div>
          ) : null}
          {showError ? <p className="text-sm text-red-500">{showError}</p> : null}
          <div className="flex flex-col gap-2">
            {showEpisodes.map((episode) => (
              <EpisodeRow
                key={episode.id}
                episode={episode}
                expanded={expandedId === episode.id}
                onToggleExpand={() =>
                  setExpandedId((current) => (current === episode.id ? null : episode.id))
                }
                onPlayAt={(ep, seconds) => playEpisode(ep, seconds, showEpisodes)}
              />
            ))}
          </div>
          {!showLoading && !showEpisodes.length && !showError ? (
            <p className="py-8 text-center text-sm text-muted">
              This feed has no playable episodes.
            </p>
          ) : null}
        </>
      ) : (
        <>
          <div className="mb-4 flex gap-2" role="tablist" aria-label="Podcast sections">
            <Button
             
              variant={tab === 'following' ? 'contained' : 'text'}
              onClick={() => setTab('following')}
            >
              Following ({follows.length})
            </Button>
            <Button
             
              variant={tab === 'search' ? 'contained' : 'text'}
              onClick={() => setTab('search')}
            >
              Search
            </Button>
          </div>

          {tab === 'following' ? (
            <>
              {refreshing ? (
                <p className="mb-2 text-xs text-muted">Refreshing feeds…</p>
              ) : null}
              {feedError ? <p className="text-sm text-red-500">{feedError}</p> : null}
              {feedLoading && !feedEpisodes.length ? (
                <div className="flex justify-center py-10">
                  <Spinner />
                </div>
              ) : null}
              {!feedLoading && !feedEpisodes.length ? (
                <div className="rounded-2xl border border-line bg-surface/60 p-6 text-center">
                  <p className="font-bold">No podcasts yet</p>
                  <p className="mt-1 text-sm text-muted">
                    Search for a show, or paste an RSS feed URL — then follow it and
                    new episodes will appear here.
                  </p>
                  <div className="mt-4">
                    <Button onClick={() => setTab('search')}>
                      Search podcasts
                    </Button>
                  </div>
                </div>
              ) : null}
              <div className="flex flex-col gap-2">
                {feedEpisodes.map((episode) => (
                  <EpisodeRow
                    key={episode.id}
                    episode={episode}
                    expanded={expandedId === episode.id}
                    onToggleExpand={() =>
                      setExpandedId((current) => (current === episode.id ? null : episode.id))
                    }
                    onPlayAt={(ep, seconds) => playEpisode(ep, seconds)}
                  />
                ))}
              </div>
              {follows.length > 0 ? (
                <div className="mt-6">
                  <h3 className="mb-2 text-sm font-bold">Followed shows</h3>
                  <div className="flex flex-wrap gap-2">
                    {follows.map((follow) => (
                      <button
                        key={follow.feedUrl}
                        type="button"
                        onClick={() => setSearchParams({ feed: follow.feedUrl })}
                        className="flex items-center gap-2 rounded-full border border-line bg-surface/60 py-1 pe-3 ps-1 text-sm hover:underline"
                      >
                        {follow.thumbnail ? (
                          <img
                            src={follow.thumbnail}
                            alt=""
                            className="size-7 rounded-full object-cover"
                          />
                        ) : null}
                        {follow.title}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </>
          ) : (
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
                  placeholder="Search Apple Podcasts…"
                  aria-label="Search podcasts"
                  className="min-w-0 flex-1 rounded-full border border-line bg-surface px-4 py-2 text-sm outline-none focus:border-accent"
                />
                <Button type="submit" disabled={searching || !query.trim()}>
                  Search
                </Button>
              </form>
              <form
                className="mb-4 flex gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void addByUrl();
                }}
              >
                <input
                  type="url"
                  value={rssUrl}
                  onChange={(event) => setRssUrl(event.target.value)}
                  placeholder="Or paste an RSS feed URL…"
                  aria-label="Add podcast by RSS feed URL"
                  className="min-w-0 flex-1 rounded-full border border-line bg-surface px-4 py-2 text-sm outline-none focus:border-accent"
                />
                <Button variant="text" type="submit" disabled={searching || !rssUrl.trim()}>
                  Add feed
                </Button>
              </form>
              {searching ? (
                <div className="flex justify-center py-8">
                  <Spinner />
                </div>
              ) : null}
              {searchError ? <p className="text-sm text-red-500">{searchError}</p> : null}
              {foundShows.length > 0 ? (
                <>
                  <h3 className="mb-2 text-sm font-bold">Shows</h3>
                  <div className="mb-4 flex flex-col gap-2">
                    {foundShows.map((found) => (
                      <button
                        key={found.feedUrl}
                        type="button"
                        onClick={() => setSearchParams({ feed: found.feedUrl })}
                        className="flex items-center gap-3 rounded-2xl border border-line bg-surface/60 p-3 text-left hover:border-accent"
                      >
                        {found.thumbnail ? (
                          <img
                            src={found.thumbnail}
                            alt=""
                            className="size-12 rounded-xl object-cover"
                          />
                        ) : null}
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-bold">{found.title}</span>
                          <span className="block truncate text-xs text-muted">
                            {found.author}
                            {found.episodeCount ? ` · ${found.episodeCount} episodes` : ''}
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                </>
              ) : null}
              {foundEpisodes.length > 0 ? (
                <>
                  <h3 className="mb-2 text-sm font-bold">Episodes</h3>
                  <div className="flex flex-col gap-2">
                    {foundEpisodes.map((episode) => (
                      <EpisodeRow
                        key={episode.id}
                        episode={episode}
                        expanded={expandedId === episode.id}
                        onToggleExpand={() =>
                          setExpandedId((current) => (current === episode.id ? null : episode.id))
                        }
                        onPlayAt={(ep, seconds) => playEpisode(ep, seconds, foundEpisodes)}
                      />
                    ))}
                  </div>
                </>
              ) : null}
              {!searching && !searchError && !foundShows.length && !foundEpisodes.length ? (
                <p className="py-6 text-center text-sm text-muted">
                  Search Apple Podcasts by show or episode name — no account, no key.
                </p>
              ) : null}
            </>
          )}
        </>
      )}
    </Container>
  );
}
