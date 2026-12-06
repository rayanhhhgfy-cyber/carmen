/**
 * Tests for the honest player error text (`playbackErrors.ts`).
 *
 * The repro (2026-12-06, Rayyan's phone): Fairuz "Kifak Inta" fails on
 * the website because Render 502s it (YouTube bot-checks Render's IP
 * for that song), and the player showed "Playback was blocked by the
 * system (AbortError)". A mocked 502 /stream answer — the probe result
 * below — must produce "Couldn't load this song from Render Relay",
 * never the "blocked by the system" text: the AbortError was the
 * player's own fallback chain re-loading the element, i.e. a load
 * failure, not a system block. Pure decision logic only; no audio
 * element, no network.
 */
import { describe, expect, it } from 'vitest';

import {
  loadFailureMessage,
  playRejectionMessage,
  type TerminalLoadFailure,
} from './playbackErrors';

function domError(name: string): DOMException {
  return new DOMException('interrupted', name);
}

describe('playRejectionMessage', () => {
  it('says nothing for AbortError — the interrupting load owns the error', () => {
    expect(playRejectionMessage(domError('AbortError'), 'Render Relay')).toBeNull();
    expect(playRejectionMessage(domError('AbortError'), null)).toBeNull();
  });

  it('keeps "blocked by the system" only for a genuine NotAllowedError', () => {
    expect(playRejectionMessage(domError('NotAllowedError'), 'Render Relay')).toBe(
      'Playback was blocked by the system (NotAllowedError)',
    );
  });

  it('names the source for any other rejection', () => {
    expect(playRejectionMessage(domError('NotSupportedError'), 'Render Relay')).toBe(
      "Couldn't load this song from Render Relay",
    );
  });

  it('falls back to a generic message with no source label', () => {
    expect(playRejectionMessage(domError('NotSupportedError'), null)).toBe(
      "Couldn't play this song (NotSupportedError)",
    );
  });
});

describe('loadFailureMessage — the Kifak Inta repro', () => {
  const renderRelay: TerminalLoadFailure = {
    sourceLabel: 'Render Relay',
    primaryLabel: 'Render Relay',
    probeApplies: true,
    probe: { ok: false, status: 502 },
    errorCode: 2,
    networkState: 3,
    readyState: 0,
    hadSource: true,
  };

  it('a 502 from the relay names Render Relay — never "blocked by the system"', () => {
    const message = loadFailureMessage(renderRelay);
    expect(message).toBe("Couldn't load this song from Render Relay (server error 502)");
    expect(message).not.toContain('blocked by the system');
    expect(message).not.toContain('AbortError');
  });

  it('an unreachable relay still names it', () => {
    const message = loadFailureMessage({ ...renderRelay, probe: null });
    expect(message).toBe("Couldn't load this song from Render Relay");
    expect(message).not.toContain('blocked by the system');
  });

  it('a healthy server + element failure names the source the element was on, with diagnostics', () => {
    const message = loadFailureMessage({
      sourceLabel: 'Relay Server',
      primaryLabel: 'Render Relay',
      probeApplies: true,
      probe: { ok: true, status: 206 },
      errorCode: 4,
      networkState: 3,
      readyState: 0,
      hadSource: true,
    });
    expect(message).toBe(
      "Couldn't load this song from Relay Server (audio error 4, net 3, ready 0)",
    );
    expect(message).not.toContain('blocked by the system');
  });

  it('an element failure with no media error still names the source', () => {
    const message = loadFailureMessage({
      sourceLabel: 'Relay Server',
      primaryLabel: 'Render Relay',
      probeApplies: true,
      probe: { ok: true, status: 206 },
      errorCode: null,
      networkState: 3,
      readyState: 0,
      hadSource: true,
    });
    expect(message).toBe(
      "Couldn't load this song from Relay Server (no media error, net 3, ready 0)",
    );
  });

  it('a podcast failure names the podcast source, never the stream server', () => {
    const message = loadFailureMessage({
      sourceLabel: 'Podcast',
      primaryLabel: 'Render Relay',
      probeApplies: false,
      probe: { ok: false, status: 502 },
      errorCode: 2,
      networkState: 3,
      readyState: 0,
      hadSource: true,
    });
    // The probe answer is meaningless for a podcast (it tests an
    // unrelated music URL), so the element diagnostics ride along
    // instead — but the stream server is never named.
    expect(message).toBe("Couldn't load this song from Podcast (audio error 2, net 3, ready 0)");
    expect(message).not.toContain('Render Relay');
  });

  it('no load-failure message ever says "blocked by the system"', () => {
    // Belt and braces: the phrase belongs to the autoplay gate only.
    const messages = [
      loadFailureMessage(renderRelay),
      loadFailureMessage({ ...renderRelay, probe: null }),
      loadFailureMessage({ ...renderRelay, probe: { ok: true, status: 206 } }),
    ];
    for (const message of messages) {
      expect(message).not.toContain('blocked by the system');
    }
  });
});
