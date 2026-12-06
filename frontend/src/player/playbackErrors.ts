/**
 * Honest player error text: what the banner says when a song will not
 * play, and which failures may never wear the "blocked by the system"
 * label.
 *
 * The bug (2026-12-06, Rayyan's phone): Fairuz "Kifak Inta" fails on
 * the website because Render 502s it (YouTube bot-checks Render's IP
 * for that song), and the player showed "Playback was blocked by the
 * system (AbortError)". Nothing blocked anything: the play() the banner
 * blamed was aborted by the player's own fallback chain re-loading the
 * element after the relay answered 502 — a load failure, not a system
 * block. An AbortError out of a failed resolve is therefore never a
 * banner: the load that interrupted the play owns the error now, and
 * the fallback chain surfaces the real cause when it gives up.
 *
 * The only genuine system block is NotAllowedError: the browser's
 * autoplay / gesture gate refusing play() (tap expired, no gesture).
 * That one keeps the "blocked by the system" wording, with its real
 * name attached. Every other rejection is a load failure and names
 * the source that failed.
 *
 * Pure functions only — no audio element, no network — so the repro is
 * unit-testable (`playbackErrors.test.ts`).
 */

import type { AudioSource } from '../offline/source';
import {
  PLAYBACK_SOURCE_LABELS,
  playbackSourceForAudioSource,
  playbackSourceForStreamUrl,
} from './sourceLabel';

/** The display label ("Render Relay", "YouTube Music", ...) for a source. */
export function labelForAudioSource(source: AudioSource | null): string {
  const id = playbackSourceForAudioSource(source);
  return PLAYBACK_SOURCE_LABELS[id ?? 'carmen'];
}

/** The display label for a `/stream` URL's server (the probe target). */
export function labelForStreamUrl(url: string): string {
  return PLAYBACK_SOURCE_LABELS[playbackSourceForStreamUrl(url)];
}

/**
 * What a play() rejection means for the banner, or null when it means
 * nothing at all.
 *
 * - AbortError → null: the play was interrupted by a new load — the
 *   player itself re-pointing the element (retry, fallback, source
 *   switch). The interrupting load owns the error; showing a banner
 *   for the interrupted play would blame the system for the player's
 *   own reload.
 * - NotAllowedError → the genuine system block (autoplay / gesture
 *   gate): the only case that keeps the "blocked by the system" text.
 * - Anything else → a load failure of the source the element is on:
 *   "Couldn't load this song from <source>".
 */
export function playRejectionMessage(
  error: unknown,
  sourceLabel: string | null,
): string | null {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'AbortError') return null;
  if (name === 'NotAllowedError') {
    return `Playback was blocked by the system (${name})`;
  }
  if (sourceLabel) return `Couldn't load this song from ${sourceLabel}`;
  return `Couldn't play this song (${typeof name === 'string' ? name : 'unknown'})`;
}

/** What the stream probe found, for the terminal load-failure message. */
export interface LoadProbeResult {
  /** The probe GET answered at all (server reachable). */
  ok: boolean;
  /** HTTP status when it answered, e.g. 502. */
  status: number;
}

export interface TerminalLoadFailure {
  /** Label of the source the element was on when the chain gave up. */
  sourceLabel: string;
  /** Label of the primary stream server the probe tested. */
  primaryLabel: string;
  /**
   * True when the probe speaks about this failure: the failing source
   * was a network stream leg (relay / direct). For a podcast enclosure
   * or an audiobook file the probe tests an unrelated music URL, so
   * its answer must never name the stream server.
   */
  probeApplies: boolean;
  /** The probe result, or null when the probe itself threw (unreachable). */
  probe: LoadProbeResult | null;
  /** Media-element diagnostics captured when the error fired. */
  errorCode: number | null;
  networkState: number;
  readyState: number;
  /** The element had a source URL when it errored. */
  hadSource: boolean;
}

/**
 * The banner when the whole fallback chain has given up on a song.
 * Always names the source that failed — never the system:
 *
 * - The probe says the primary stream server itself failed (502, ...):
 *   the failure belongs to that server, so it is named with its status.
 * - The probe never answered (server unreachable): the primary server
 *   is named without a status — it could not be reached at all.
 * - The probe says the server is fine: the <audio> element itself
 *   failed on the source it was on, so that source is named and the
 *   captured media diagnostics ride along for the bug report.
 * - The probe does not apply (podcast / audiobook): the source the
 *   element was on is named, and no stream-server status is claimed.
 */
export function loadFailureMessage(failure: TerminalLoadFailure): string {
  const { sourceLabel, primaryLabel, probeApplies, probe } = failure;
  if (probeApplies && probe && !probe.ok) {
    return `Couldn't load this song from ${primaryLabel} (server error ${probe.status})`;
  }
  const label = probeApplies && probe === null ? primaryLabel : sourceLabel;
  const base = `Couldn't load this song from ${label}`;
  if (!probeApplies || (probe && probe.ok)) {
    if (failure.errorCode !== null) {
      return `${base} (audio error ${failure.errorCode}, net ${failure.networkState}, ready ${failure.readyState})`;
    }
    if (failure.hadSource) {
      return `${base} (no media error, net ${failure.networkState}, ready ${failure.readyState})`;
    }
  }
  return base;
}
