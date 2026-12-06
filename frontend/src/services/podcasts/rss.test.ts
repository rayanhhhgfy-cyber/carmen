// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

import {
  fetchFeed,
  htmlToText,
  isRssId,
  parseFeed,
  parseItunesDuration,
  rssId,
  rssUrl,
} from './rss';

const FEED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>The Fixture Show</title>
    <itunes:author>Fixture Media</itunes:author>
    <description>A show about fixtures &amp; tests.</description>
    <itunes:image href="https://example.com/art.jpg" />
    <itunes:type>episodic</itunes:type>
    <item>
      <title>Episode 3: Video</title>
      <pubDate>Mon, 01 Dec 2026 10:00:00 GMT</pubDate>
      <enclosure url="https://cdn.example.com/ep3.mp4" type="video/mp4" length="1" />
      <itunes:duration>1:02:05</itunes:duration>
      <guid>ep-3</guid>
    </item>
    <item>
      <title>Episode 2</title>
      <pubDate>Sun, 30 Nov 2026 10:00:00 GMT</pubDate>
      <enclosure url="https://dts.podtrac.com/redirect.mp3/cdn.example.com/ep2.mp3?x=1&amp;y=2" type="audio/mpeg" length="1" />
      <itunes:duration>3723</itunes:duration>
      <itunes:image href="https://example.com/ep2.jpg" />
      <content:encoded><![CDATA[<p>Full notes</p><script>alert(1)</script>]]></content:encoded>
      <podcast:chapters url="https://example.com/ep2/chapters.json?a=1&amp;b=2" type="application/json+chapters" />
      <guid>ep-2</guid>
    </item>
    <item>
      <title>Episode 1</title>
      <pubDate>Sat, 29 Nov 2025 10:00:00 GMT</pubDate>
      <enclosure url="https://cdn.example.com/ep1.mp3" type="audio/mpeg" length="1" />
      <itunes:duration>45:10</itunes:duration>
    </item>
    <item>
      <title>A text-only post</title>
      <description>No enclosure here.</description>
    </item>
  </channel>
</rss>`;

describe('rssId', () => {
  it('round-trips the enclosure URL', () => {
    const url = 'https://cdn.example.com/ep.mp3?x=1&y=2';
    expect(isRssId(rssId(url))).toBe(true);
    expect(rssUrl(rssId(url))).toBe(url);
    expect(rssUrl('dQw4w9WgXcQ')).toBeNull();
  });
});

describe('parseItunesDuration', () => {
  it('reads seconds, MM:SS and H:MM:SS', () => {
    expect(parseItunesDuration('3723')).toBe(3723);
    expect(parseItunesDuration('45:10')).toBe(2710);
    expect(parseItunesDuration('1:02:05')).toBe(3725);
    expect(parseItunesDuration('3723.9')).toBe(3723);
    expect(parseItunesDuration('')).toBeNull();
    expect(parseItunesDuration('nope')).toBeNull();
    expect(parseItunesDuration('1:2:3:4')).toBeNull();
  });
});

describe('htmlToText', () => {
  it('strips tags and drops scripts', () => {
    expect(htmlToText('<p>Hello <b>world</b></p><script>alert(1)</script>')).toBe(
      'Hello world',
    );
  });
});

describe('parseFeed', () => {
  it('reads the show and only episodes with enclosures', () => {
    const { show, episodes } = parseFeed('https://example.com/feed.xml', FEED_XML);
    expect(show.id).toBe('https://example.com/feed.xml');
    expect(show.title).toBe('The Fixture Show');
    expect(show.author).toBe('Fixture Media');
    expect(show.thumbnail).toBe('https://example.com/art.jpg');
    expect(show.description).toBe('A show about fixtures & tests.');
    expect(show.serial).toBe(false);
    expect(episodes).toHaveLength(3);

    const ep3 = episodes[0]!;
    expect(ep3.title).toBe('Episode 3: Video');
    expect(ep3.id).toBe('PODURL:https%3A%2F%2Fcdn.example.com%2Fep3.mp4');
    expect(ep3.isVideo).toBe(true);
    expect(ep3.durationSecs).toBe(3725);
    expect(ep3.guid).toBe('ep-3');

    const ep2 = episodes[1]!;
    expect(ep2.enclosureUrl).toBe(
      'https://dts.podtrac.com/redirect.mp3/cdn.example.com/ep2.mp3?x=1&y=2',
    );
    expect(ep2.durationSecs).toBe(3723);
    expect(ep2.thumbnail).toBe('https://example.com/ep2.jpg');
    expect(ep2.description).toContain('Full notes');
    expect(ep2.description).not.toContain('alert');
    expect(ep2.chaptersUrl).toBe('https://example.com/ep2/chapters.json?a=1&b=2');
    expect(ep3.chaptersUrl).toBeNull();

    expect(episodes[2]!.durationSecs).toBe(2710);
    expect(episodes[2]!.description).toBeNull();
  });

  it('only the channel itunes:type counts for serial', () => {
    const serial = FEED_XML.replace(
      '<itunes:type>episodic</itunes:type>',
      '<itunes:type>serial</itunes:type>',
    );
    expect(parseFeed('https://example.com/f.xml', serial).show.serial).toBe(true);
  });

  it('rejects garbage', () => {
    expect(() => parseFeed('u', '<html><body>nope</body></html>')).toThrow(
      /not a podcast feed/,
    );
  });
});

describe('fetchFeed', () => {
  it('returns parsed feed + validators, and null on 304', async () => {
    const headers = new Headers({
      etag: '"abc"',
      'last-modified': 'Mon, 01 Dec 2026 10:00:00 GMT',
    });
    const ok = new Response(FEED_XML, { status: 200, headers });
    const fetchImpl = vi.fn().mockResolvedValue(ok);
    const fetched = await fetchFeed('https://example.com/feed.xml', undefined, fetchImpl);
    expect(fetched?.show.title).toBe('The Fixture Show');
    expect(fetched?.episodes).toHaveLength(3);
    expect(fetched?.etag).toBe('"abc"');
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://example.com/feed.xml',
      expect.objectContaining({ headers: expect.anything() }),
    );

    const notModified = new Response(null, { status: 304 });
    expect(
      await fetchFeed('https://example.com/feed.xml', undefined, vi.fn().mockResolvedValue(notModified)),
    ).toBeNull();
  });

  it('throws on HTTP errors', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('nope', { status: 404 }));
    await expect(
      fetchFeed('https://example.com/feed.xml', undefined, fetchImpl),
    ).rejects.toThrow(/HTTP 404/);
  });
});
