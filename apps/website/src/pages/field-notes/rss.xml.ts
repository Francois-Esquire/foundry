import type { APIRoute } from "astro";
import { headline, noteUrl, publishedNotes, xml } from "../../notes";

export const GET: APIRoute = async ({ site }) => {
  const notes = (await publishedNotes()).sort(
    (a, b) => b.data.published.getTime() - a.data.published.getTime()
  );
  const items = notes.map((note) => {
    const url = new URL(noteUrl(note), site).href;
    return `<item>
    <title>${xml(headline(note))}</title>
    <link>${url}</link>
    <guid>${url}</guid>
    <dc:creator>${xml(note.data.author)}</dc:creator>
    <pubDate>${note.data.published.toUTCString()}</pubDate>
    <description>${xml(note.data.description)}</description>
  </item>`;
  });
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel>
  <title>Foundry Field Notes</title>
  <link>${new URL("/field-notes/", site)}</link>
  <description>A handbook for running coding agents on your own machine without lowering your standards.</description>
  ${items.join("\n")}
</channel>
</rss>`,
    { headers: { "Content-Type": "application/rss+xml; charset=utf-8" } }
  );
};
