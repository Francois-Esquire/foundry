import type { APIRoute } from "astro";
import { noteUrl, publishedNotes } from "../notes";

interface SitemapEntry {
  readonly lastmod?: string;
  readonly path: string;
}

const isoDate = (date: Date) => date.toISOString().slice(0, 10);

export const GET: APIRoute = async ({ site }) => {
  const notes = await publishedNotes();
  const latestTimestamp = Math.max(
    ...notes.map((note) => note.data.published.getTime())
  );
  const newestNoteDate = Number.isFinite(latestTimestamp)
    ? isoDate(new Date(latestTimestamp))
    : undefined;

  const entries: SitemapEntry[] = [
    { path: "/" },
    { path: "/marbles/" },
    { path: "/prompts/" },
    { path: "/research/" },
    { lastmod: newestNoteDate, path: "/field-notes/" },
    { lastmod: newestNoteDate, path: "/field-notes/try/" },
    { lastmod: newestNoteDate, path: "/field-notes/topics/" },
    ...notes.map((note) => ({
      lastmod: isoDate(note.data.published),
      path: noteUrl(note),
    })),
    { path: "/tools/" },
    { path: "/spyglass/" },
    { path: "/works/" },
  ];

  const urls = entries
    .map(({ lastmod, path }) => {
      const loc = new URL(path, site).href;
      return lastmod
        ? `<url><loc>${loc}</loc><lastmod>${lastmod}</lastmod></url>`
        : `<url><loc>${loc}</loc></url>`;
    })
    .join("");

  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`,
    { headers: { "Content-Type": "application/xml; charset=utf-8" } }
  );
};
