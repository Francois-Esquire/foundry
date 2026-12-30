import { type CollectionEntry, getCollection } from "astro:content";

export type Note = CollectionEntry<"articles">;

export async function publishedNotes() {
  const notes = await getCollection("articles", ({ data }) => !data.draft);
  return notes.sort((a, b) => a.data.chapter - b.data.chapter);
}

export const chapterName = (note: Note) =>
  note.data.shortTitle ?? headline(note);
export const numberOf = (note: Note) =>
  String(note.data.chapter).padStart(2, "0");

export const fieldNotesDescription =
  "A handbook for running coding agents on your own machine without lowering your standards. Twelve notes build one working folder, a part and a habit at a time. A few more take the same parts to design and research work.";

interface Stage {
  readonly name: string;
  readonly promise: string;
  readonly series: "handbook" | "standalone";
}

export const stages: Record<Note["data"]["stage"], Stage> = {
  Change: {
    name: "One change",
    promise:
      "A task goes from filed to shipped, and a machine checks it before a model or a person does.",
    series: "handbook",
  },
  Elsewhere: {
    name: "Other work",
    promise:
      "The same parts on design and research work. Each note stands alone.",
    series: "standalone",
  },
  Herd: {
    name: "The herd",
    promise:
      "Several agents work at once, inside what you can review and afford.",
    series: "handbook",
  },
  Machine: {
    name: "Your own machine",
    promise:
      "Your checks, one agent and its limits, written down as code you can run.",
    series: "handbook",
  },
};

export function neighborsOf(notes: readonly Note[], note: Note) {
  const { series } = stages[note.data.stage];
  const shelf = notes.filter(
    ({ data }) => stages[data.stage].series === series
  );
  const index = shelf.indexOf(note);
  return { next: shelf[index + 1], previous: shelf[index - 1] };
}

export const noteUrl = (note: Note) => `/field-notes/${note.id}/`;
export const headline = ({ data }: Note) =>
  [data.title, data.subtitle].filter(Boolean).join(" ");

export function xml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
