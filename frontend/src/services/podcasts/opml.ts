/**
 * OPML import / export of follows — Spotless's `podcasts::opml` approach:
 * strict parse first, a plain attribute scan when the file isn't strict
 * OPML (several apps export slightly broken XML), nested folders walked,
 * duplicates dropped. Export writes one outline per follow; an empty
 * export is still valid OPML.
 */

import type { PodcastFollow, PodcastShow } from './types';

export interface OpmlEntry {
  title: string;
  /** The feed URL — a show's id. */
  feedUrl: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Build the OPML document for a list of shows. */
export function exportOpml(shows: readonly Pick<PodcastShow, 'title' | 'feedUrl'>[]): string {
  const outlines = shows
    .filter((show) => show.feedUrl.startsWith('http'))
    .map(
      (show) =>
        `    <outline text="${escapeXml(show.title)}" title="${escapeXml(show.title)}" type="rss" xmlUrl="${escapeXml(show.feedUrl)}" />`,
    );
  if (!outlines.length) {
    outlines.push('    <outline text="No subscriptions" />');
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    '  <head>',
    '    <title>Carmen podcast subscriptions</title>',
    '  </head>',
    '  <body>',
    ...outlines,
    '  </body>',
    '</opml>',
    '',
  ].join('\n');
}

function pushEntry(out: OpmlEntry[], title: string, url: string): void {
  const feedUrl = url.trim();
  if (!feedUrl.startsWith('http://') && !feedUrl.startsWith('https://')) return;
  out.push({ title: title.trim() || feedUrl, feedUrl });
}

const ATTR_RE = /\b(xmlUrl|text|title)\s*=\s*"([^"]*)"/gi;

/** Fallback scan: every `<outline …>` tag's attributes, in order. */
function scanOutlines(xml: string, out: OpmlEntry[]): void {
  const tagRe = /<outline\b[^>]*>/gi;
  let tag: RegExpExecArray | null;
  while ((tag = tagRe.exec(xml)) !== null) {
    let url: string | null = null;
    let text = '';
    ATTR_RE.lastIndex = 0;
    let attr: RegExpExecArray | null;
    while ((attr = ATTR_RE.exec(tag[0])) !== null) {
      const value = unescapeXml(attr[2] ?? '');
      if (attr[1]?.toLowerCase() === 'xmlurl') url = value;
      else if (!text) text = value;
    }
    if (url) pushEntry(out, text, url);
  }
}

/**
 * Every feed in an OPML file, nested folders included, deduplicated.
 * A strict DOM parse is tried first; the attribute scan covers files
 * that are not well-formed XML.
 */
export function importOpml(xml: string): OpmlEntry[] {
  const out: OpmlEntry[] = [];
  let parsed = false;
  try {
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    if (!doc.querySelector('parsererror')) {
      parsed = true;
      for (const outline of Array.from(doc.getElementsByTagName('outline'))) {
        const url = outline.getAttribute('xmlUrl');
        if (url) {
          pushEntry(
            out,
            outline.getAttribute('title') ?? outline.getAttribute('text') ?? '',
            url,
          );
        }
      }
    }
  } catch {
    parsed = false;
  }
  if (!parsed) scanOutlines(xml, out);
  const seen = new Set<string>();
  return out.filter((entry) => {
    if (seen.has(entry.feedUrl)) return false;
    seen.add(entry.feedUrl);
    return true;
  });
}

export function followsToOpml(follows: readonly PodcastFollow[]): string {
  return exportOpml(follows.map((follow) => ({ title: follow.title, feedUrl: follow.feedUrl })));
}
