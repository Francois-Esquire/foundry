import type { APIRoute } from "astro";
import { pngResponse, renderChapterCard } from "../../../lib/og";
import { type Note, numberOf, publishedNotes, stages } from "../../../notes";

export async function getStaticPaths() {
  return (await publishedNotes()).map((note) => ({
    params: { slug: note.id },
    props: { note },
  }));
}

export const GET: APIRoute<{ note: Note }> = async ({ props: { note } }) => {
  const { title, subtitle, illustration, panorama, stage } = note.data;
  const stageInfo = stages[stage];
  const label = stageInfo.series === "handbook" ? "Chapter" : "Note";

  return pngResponse(
    await renderChapterCard({
      art: panorama ?? illustration,
      meta: `${label} ${numberOf(note)} \u00b7 ${stageInfo.name}`,
      subtitle,
      title,
    })
  );
};
