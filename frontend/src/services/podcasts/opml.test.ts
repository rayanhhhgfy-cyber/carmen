// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { exportOpml, followsToOpml, importOpml } from './opml';

const OPML = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>Subscriptions</title></head>
  <body>
    <outline text="Folder">
      <outline text="The Fixture Show" title="The Fixture Show" type="rss" xmlUrl="https://example.com/feed.xml" />
      <outline text="Second &amp; Show" xmlUrl="https://example.com/second.xml" />
    </outline>
    <outline text="Dup" xmlUrl="https://example.com/feed.xml" />
    <outline text="No URL here" />
  </body>
</opml>`;

describe('importOpml', () => {
  it('imports nested feeds and dedupes', () => {
    const entries = importOpml(OPML);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({ title: 'The Fixture Show', feedUrl: 'https://example.com/feed.xml' });
    expect(entries[1]!.title).toBe('Second & Show');
  });

  it('falls back to an attribute scan on broken XML', () => {
    const broken =
      '<opml version="9"><body><outline text="X" xmlUrl="https://x/f?a=1&amp;b=2"><outline text="bad"></body>';
    const entries = importOpml(broken);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.feedUrl).toBe('https://x/f?a=1&b=2');
    expect(importOpml('not xml')).toEqual([]);
  });

  it('round-trips through export', () => {
    const shows = [
      { title: 'A & B <show>', feedUrl: 'https://example.com/feed.xml' },
      { title: 'Yt', feedUrl: 'https://example.com/y.xml' },
    ];
    const xml = exportOpml(shows);
    expect(xml).toContain('A &amp; B &lt;show&gt;');
    const back = importOpml(xml);
    expect(back).toHaveLength(2);
    expect(back[0]!.title).toBe('A & B <show>');
    expect(back[1]!.feedUrl).toBe('https://example.com/y.xml');
  });

  it('an empty export is still valid OPML', () => {
    expect(importOpml(exportOpml([]))).toEqual([]);
    expect(
      followsToOpml([
        {
          feedUrl: 'https://example.com/f.xml',
          title: 'F',
          author: '',
          thumbnail: null,
          followedAt: 0,
          etag: null,
          lastModified: null,
        },
      ]),
    ).toContain('https://example.com/f.xml');
  });
});

describe('exportOpml', () => {
  it('skips non-http feeds', () => {
    expect(exportOpml([{ title: 'X', feedUrl: 'ftp://x/f.xml' }])).not.toContain('ftp://');
  });
});
