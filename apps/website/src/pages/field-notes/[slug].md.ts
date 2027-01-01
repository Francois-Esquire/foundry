import type { APIRoute, GetStaticPaths } from "astro";
import { type Note, publishedNotes, renderNoteMarkdown } from "../../notes";

const TRAILING_SLASH = /\/$/;

export const getStaticPaths: GetStaticPaths = async () => {
  const notes = await publishedNotes();
  return notes.map((note) => ({
    params: { slug: note.id },
    props: { note },
  }));
};

export const GET: APIRoute = ({ props, site }) => {
  const { note } = props as { note: Note };
  const origin = site
    ? site.toString().replace(TRAILING_SLASH, "")
    : "https://foundry.sh";

  return new Response(renderNoteMarkdown(note, origin), {
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
};
