import { type CollectionEntry, getCollection } from "astro:content";
import { findSourceRange } from "./lib/source-range";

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

export const fieldNotesMetaDescription =
  "A handbook for running AI coding agents locally without lowering your standards. Twelve notes build one workflow folder, one habit at a time.";

export const ranchWords: readonly (readonly [word: string, meaning: string])[] =
  [
    [
      "Chore",
      "A routine written down as a step, so code runs it the same way every time.",
    ],
    ["Whistle", "A skill. One rule an agent loads when the job calls for it."],
    [
      "Fence",
      "What an agent can touch. Its tools, its checkout and its sandbox.",
    ],
    ["Bell", "What starts a run. A clock, a changed file or a new task."],
    [
      "Rounds",
      "The checks that run on a schedule, whether or not you are there.",
    ],
    ["Gate", "An approval. Only a person opens it."],
    ["Herd", "Several agents working at the same time."],
    ["Trough", "The budget. How much model use is left before you stop."],
  ];

interface ArtworkMeta {
  readonly alt: string;
  readonly height: number;
  readonly width: number;
}

const ARTWORK: Record<string, ArtworkMeta> = {
  "/art/barn.webp": {
    alt: "An ink drawing of a wooden ranch barn on an open hillside.",
    height: 1275,
    width: 1800,
  },
  "/art/bell.svg": {
    alt: "An ink drawing of a brass hand bell.",
    height: 410,
    width: 600,
  },
  "/art/blocks.svg": {
    alt: "An ink drawing of stacked wooden toy building blocks.",
    height: 640,
    width: 960,
  },
  "/art/camera.svg": {
    alt: "An ink drawing of a vintage box camera.",
    height: 425,
    width: 620,
  },
  "/art/cards.svg": {
    alt: "An ink drawing of fanned playing cards.",
    height: 410,
    width: 600,
  },
  "/art/dog-whistle.svg": {
    alt: "An ink drawing of a metal whistle on a braided lanyard.",
    height: 640,
    width: 960,
  },
  "/art/marbles.svg": {
    alt: "An ink drawing of glass marbles gathered in a ring.",
    height: 640,
    width: 960,
  },
  "/art/mismatched-swings.svg": {
    alt: "An ink drawing of two wooden playground swings hanging side by side.",
    height: 640,
    width: 960,
  },
  "/art/notebook.svg": {
    alt: "An ink drawing of an open spiral notebook.",
    height: 460,
    width: 620,
  },
  "/art/paddock.svg": {
    alt: "An ink drawing of a wooden ranch paddock fence.",
    height: 640,
    width: 960,
  },
  "/art/pail.svg": {
    alt: "An ink drawing of a galvanized metal water pail.",
    height: 410,
    width: 600,
  },
  "/art/pencil-box.svg": {
    alt: "An ink drawing of an open wooden pencil box with pencils and a ruler.",
    height: 640,
    width: 960,
  },
  "/art/range.webp": {
    alt: "A panoramic ink drawing of open ranch hills and wooden fence lines.",
    height: 720,
    width: 3600,
  },
  "/art/rubber-stamp.svg": {
    alt: "An ink drawing of a wooden rubber stamp beside an ink pad.",
    height: 640,
    width: 960,
  },
};

export function noteArtwork(src: string): ArtworkMeta {
  return (
    ARTWORK[src] ?? {
      alt: "An ink illustration for this Foundry Field Notes chapter.",
      height: 640,
      width: 960,
    }
  );
}

export function noteOgImageAlt(note: Note): string {
  const artwork = noteArtwork(note.data.illustration);
  return `${headline(note)} — Foundry Field Notes. ${artwork.alt}`;
}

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

const articleSnippets = import.meta.glob<string>("./content/articles/*/*.txt", {
  eager: true,
  import: "default",
  query: "?raw",
});

const snippetsBySlug = new Map<string, string>(
  Object.entries(articleSnippets).map(([file, content]) => [
    file.split("/").at(-2) ?? "",
    content,
  ])
);

const IMPORT_LINE_RE = /^import\s.+;\s*$/gm;
const FIGURE_RE = /<Figure\b[^>]*\bcaption="([^"]+)"[^>]*>[\s\S]*?<\/Figure>/g;
const MARGIN_NOTE_RE =
  /<MarginNote\b[^>]*\blabel="([^"]+)"[^>]*>([\s\S]*?)<\/MarginNote>/g;
const PRACTICE_RE =
  /<Practice\b[^>]*\btitle="([^"]+)"[^>]*>([\s\S]*?)<\/Practice>/g;
const SNIPPET_RE = /<Snippet\b([^>]*)\/>/g;
const INK_CODE_SINGLE_RE = /<InkCode\b[^>]*code=\{'([^']*)'\}[^>]*\/>/g;
const INK_CODE_BACKTICK_RE = /<InkCode\b[^>]*code=\{`([^`]*)`\}[^>]*\/>/g;
const SELF_CLOSING_JSX_RE = /^<[A-Z][A-Za-z0-9]*\b[^>]*\/>\s*$/gm;
const ATTR_START_RE = /\bstart="([^"]+)"/;
const ATTR_END_RE = /\bend="([^"]+)"/;
const ATTR_DOWNLOAD_RE = /\bdownload="([^"]+)"/;
const ATTR_LANG_RE = /\blang="([^"]+)"/;
const EXCESS_BLANK_LINES_RE = /\n{3,}/g;

function normalizeIndentedBlock(block: string): string {
  return block
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .join("\n");
}

export function cleanNoteBody(note: Note): string {
  const source = snippetsBySlug.get(note.id);
  let body = note.body ?? "";

  body = body.replace(IMPORT_LINE_RE, "");

  body = body.replace(
    FIGURE_RE,
    (_match, caption: string) => `*[Figure: ${caption}]*`
  );

  body = body.replace(
    MARGIN_NOTE_RE,
    (_match, label: string, inner: string) => {
      const text = normalizeIndentedBlock(inner).replaceAll("\n", "\n> ");
      return `> **${label}:** ${text}`;
    }
  );

  body = body.replace(
    PRACTICE_RE,
    (_match, practiceTitle: string, inner: string) => {
      const text = normalizeIndentedBlock(inner);
      return `### The practice: ${practiceTitle}\n\n${text}`;
    }
  );

  body = body.replace(SNIPPET_RE, (_match, attrs: string) => {
    if (!source) {
      return "";
    }
    const start = attrs.match(ATTR_START_RE)?.[1];
    const end = attrs.match(ATTR_END_RE)?.[1];
    const download = attrs.match(ATTR_DOWNLOAD_RE)?.[1];
    const lang = attrs.match(ATTR_LANG_RE)?.[1] ?? "ts";
    const lines = source.trimEnd().split("\n");
    const { first, indent, last } = findSourceRange(lines, {
      end,
      label: download ?? note.id,
      start,
    });
    const code = lines
      .slice(first, last + 1)
      .map((line) => line.slice(indent))
      .join("\n");
    const header = download ? `// ${download}\n` : "";
    return `\`\`\`${lang}\n${header}${code}\n\`\`\``;
  });

  body = body.replace(
    INK_CODE_SINGLE_RE,
    (_match, code: string) =>
      `\`\`\`ts\n${code.replaceAll("\\n", "\n")}\n\`\`\``
  );

  body = body.replace(
    INK_CODE_BACKTICK_RE,
    (_match, code: string) => `\`\`\`ts\n${code}\n\`\`\``
  );

  body = body.replace(SELF_CLOSING_JSX_RE, "");

  return body.replace(EXCESS_BLANK_LINES_RE, "\n\n").trim();
}

export function renderNoteMarkdown(note: Note, origin: string): string {
  const { author, chapter, description, practice, published, stage, topics } =
    note.data;
  const canonical = `${origin}${noteUrl(note)}`;
  const publishedIso = published.toISOString().slice(0, 10);
  const fullTitle = headline(note);
  const body = cleanNoteBody(note);

  return [
    "---",
    `title: ${JSON.stringify(fullTitle)}`,
    `description: ${JSON.stringify(description)}`,
    `chapter: ${chapter}`,
    `stage: ${JSON.stringify(stages[stage].name)}`,
    `practice: ${JSON.stringify(practice)}`,
    `topics: [${topics.map((topic) => JSON.stringify(topic)).join(", ")}]`,
    `author: ${JSON.stringify(author)}`,
    `published: ${publishedIso}`,
    `url: ${canonical}`,
    "---",
    "",
    `# ${fullTitle}`,
    "",
    `> ${description}`,
    "",
    `Chapter ${numberOf(note)} · ${stages[stage].name} · Published ${publishedIso} · Canonical: ${canonical}`,
    "",
    body,
    "",
  ].join("\n");
}
