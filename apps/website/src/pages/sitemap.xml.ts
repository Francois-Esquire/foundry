import type { APIRoute } from "astro";
import { noteUrl, publishedNotes } from "../notes";
import { navigation } from "../site";

export const GET: APIRoute = async ({ site }) => {
  const urls = [
    "/",
    ...navigation.map(({ href }) => href),
    ...(await publishedNotes()).map(noteUrl),
    "/field-notes/try/",
    "/field-notes/topics/",
    "/tools/",
    "/spyglass/",
    "/works/",
  ]
    .map((path) => `<url><loc>${new URL(path, site)}</loc></url>`)
    .join("");
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`,
    { headers: { "Content-Type": "application/xml" } }
  );
};
