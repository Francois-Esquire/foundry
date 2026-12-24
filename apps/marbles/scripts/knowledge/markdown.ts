const FENCE_OPEN = /^\s*(`{3,}|~{3,})\s*([\w-]*)/;
const HEADING = /^#{1,6}\s+(.+?)\s*#*$/;
const LINK = /\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const NOT_SLUG = /[^\p{L}\p{N}\s_-]/gu;
const WHITESPACE = /\s/g;

interface Line {
  readonly fenced: boolean;
  readonly text: string;
}

export interface CodeBlock {
  readonly code: string;
  readonly language: string;
}

function closes(line: string, fence: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.length >= fence.length &&
    [...trimmed].every((character) => character === fence[0])
  );
}

function linesOf(text: string): Line[] {
  let fence: string | undefined;
  return text.split("\n").map((line) => {
    if (fence !== undefined) {
      if (closes(line, fence)) {
        fence = undefined;
      }
      return { fenced: true, text: line };
    }
    fence = FENCE_OPEN.exec(line)?.[1];
    return { fenced: fence !== undefined, text: line };
  });
}

export function mapProse(
  text: string,
  transform: (line: string) => string
): string {
  return linesOf(text)
    .map((line) => (line.fenced ? line.text : transform(line.text)))
    .join("\n");
}

function prose(text: string): string[] {
  return linesOf(text)
    .filter((line) => !line.fenced)
    .map((line) => line.text);
}

export function codeBlocks(text: string): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  let open: { fence: string; language: string; lines: string[] } | undefined;
  for (const line of text.split("\n")) {
    if (open === undefined) {
      const match = FENCE_OPEN.exec(line);
      if (match?.[1] !== undefined) {
        open = { fence: match[1], language: match[2] ?? "", lines: [] };
      }
    } else if (closes(line, open.fence)) {
      blocks.push({ code: open.lines.join("\n"), language: open.language });
      open = undefined;
    } else {
      open.lines.push(line);
    }
  }
  return blocks;
}

export function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(NOT_SLUG, "")
    .replace(WHITESPACE, "-");
}

export function anchorsOf(text: string): Set<string> {
  const seen = new Map<string, number>();
  const anchors = new Set<string>();
  for (const line of prose(text)) {
    const heading = HEADING.exec(line)?.[1];
    if (heading !== undefined) {
      const base = slug(heading);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      anchors.add(count === 0 ? base : `${base}-${count}`);
    }
  }
  return anchors;
}

export function linksOf(text: string): string[] {
  return prose(text).flatMap((line) =>
    [...line.matchAll(LINK)].map(([, target = ""]) => target)
  );
}
