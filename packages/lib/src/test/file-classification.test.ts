import {
  CLASSIFICATION_VERSION,
  classifyFile,
  FILE_KINDS,
} from "@foundry/lib/file-classification";
import { HTML_MIME, isTextMime, UNKNOWN_MIME } from "@foundry/lib/mime";
import { expect, it } from "vitest";

it("classifies a workspace's files and says which of them are text", () => {
  const files = [
    "src/app.tsx",
    "docs/README.MD",
    "site/index.html",
    "assets/logo.svg",
    "assets/photo.JPG",
    "data/rows.csv",
    "config/app.yaml",
    "media/clip.mp4",
    "media/voice.wav",
    "report.pdf",
    ".gitignore",
    "Makefile",
    "archive.",
    "notes.unknown",
  ];
  const seen = files.map((path) => {
    const { extension, kind, mime, name } = classifyFile(path);
    return [name, extension, kind, mime, isTextMime(mime)];
  });

  expect(seen, "classified").toEqual([
    ["app.tsx", "tsx", "code", "text/typescript", true],
    ["README.MD", "md", "document", "text/markdown", true],
    ["index.html", "html", "code", HTML_MIME, true],
    ["logo.svg", "svg", "image", "image/svg+xml", false],
    ["photo.JPG", "jpg", "image", "image/jpeg", false],
    ["rows.csv", "csv", "data", "text/csv", true],
    ["app.yaml", "yaml", "config", "application/yaml", false],
    ["clip.mp4", "mp4", "video", "video/mp4", false],
    ["voice.wav", "wav", "audio", "audio/wav", false],
    ["report.pdf", "pdf", "document", "application/pdf", false],
    [".gitignore", null, "other", null, false],
    ["Makefile", null, "other", null, false],
    ["archive.", null, "other", null, false],
    ["notes.unknown", "unknown", "other", null, false],
  ]);
  expect(
    seen.every(([, , kind]) => FILE_KINDS.includes(kind as never)),
    "known kinds"
  ).toBe(true);
  expect(CLASSIFICATION_VERSION, "version").toBe(1);
  expect(
    [
      "text/plain; charset=utf-8",
      "application/json",
      "application/javascript",
      "application/xml",
      "application/ld+json",
      "application/atom+xml",
      UNKNOWN_MIME,
    ].map(isTextMime),
    "text MIME types"
  ).toEqual([true, true, true, true, true, true, false]);
});
