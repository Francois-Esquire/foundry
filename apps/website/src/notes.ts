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

export const stageNames: Record<Note["data"]["stage"], string> = {
  Change: "One change",
  Elsewhere: "Other work",
  Herd: "The herd",
  Machine: "Your own machine",
};

export const noteUrl = (note: Note) => `/field-notes/${note.id}/`;
export const headline = ({ data }: Note) =>
  [data.title, data.subtitle].filter(Boolean).join(" ");

export function xml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
