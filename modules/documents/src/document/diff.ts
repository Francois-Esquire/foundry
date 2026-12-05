import type { DocumentChange } from "./change";

export interface DiffLine {
  readonly kind: "add" | "context" | "remove";
  readonly text: string;
}

export interface DiffStats {
  readonly addedLines: number;
  readonly removedLines: number;
  readonly selectedCount: number;
  readonly totalCount: number;
}

const MAX_LCS_CELLS = 200_000;
const LINE_SPLIT = /\r?\n/;

function splitDiffLines(text: string): readonly string[] {
  return text.length === 0 ? [] : text.split(LINE_SPLIT);
}

function buildLcsTable(
  before: readonly string[],
  after: readonly string[]
): Uint32Array {
  const width = after.length + 1;
  const table = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      if (before[i] === after[j]) {
        table[i * width + j] = (table[(i + 1) * width + j + 1] ?? 0) + 1;
      } else {
        const down = table[(i + 1) * width + j] ?? 0;
        const right = table[i * width + j + 1] ?? 0;
        table[i * width + j] = Math.max(down, right);
      }
    }
  }
  return table;
}

function backtrackLcs(
  before: readonly string[],
  after: readonly string[],
  table: Uint32Array
): DiffLine[] {
  const width = after.length + 1;
  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;

  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      result.push({ kind: "context", text: before[i] ?? "" });
      i += 1;
      j += 1;
    } else if (
      (table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0)
    ) {
      result.push({ kind: "remove", text: before[i] ?? "" });
      i += 1;
    } else {
      result.push({ kind: "add", text: after[j] ?? "" });
      j += 1;
    }
  }
  for (const text of before.slice(i)) {
    result.push({ kind: "remove", text });
  }
  for (const text of after.slice(j)) {
    result.push({ kind: "add", text });
  }
  return result;
}

export function diffLines(before: string, after: string): readonly DiffLine[] {
  const beforeLines = splitDiffLines(before);
  const afterLines = splitDiffLines(after);
  if (beforeLines.length === 0) {
    return afterLines.map((text) => ({ kind: "add", text }));
  }
  if (afterLines.length === 0) {
    return beforeLines.map((text) => ({ kind: "remove", text }));
  }

  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines.at(-(suffix + 1)) === afterLines.at(-(suffix + 1))
  ) {
    suffix += 1;
  }

  const head: DiffLine[] = beforeLines
    .slice(0, prefix)
    .map((text) => ({ kind: "context", text }));
  const midBefore = beforeLines.slice(prefix, beforeLines.length - suffix);
  const midAfter = afterLines.slice(prefix, afterLines.length - suffix);
  const tail: DiffLine[] =
    suffix > 0
      ? beforeLines
          .slice(beforeLines.length - suffix)
          .map((text) => ({ kind: "context", text }))
      : [];

  if (midBefore.length * midAfter.length > MAX_LCS_CELLS) {
    return [
      ...head,
      ...midBefore.map((text): DiffLine => ({ kind: "remove", text })),
      ...midAfter.map((text): DiffLine => ({ kind: "add", text })),
      ...tail,
    ];
  }

  const table = buildLcsTable(midBefore, midAfter);
  return [...head, ...backtrackLcs(midBefore, midAfter, table), ...tail];
}

export function diffStats(changes: readonly DocumentChange[]): DiffStats {
  let addedLines = 0;
  let removedLines = 0;
  let selectedCount = 0;
  for (const change of changes) {
    if (!change.selected) {
      continue;
    }
    selectedCount += 1;
    for (const line of diffLines(change.before, change.after)) {
      if (line.kind === "add") {
        addedLines += 1;
      } else if (line.kind === "remove") {
        removedLines += 1;
      }
    }
  }
  return {
    addedLines,
    removedLines,
    selectedCount,
    totalCount: changes.length,
  };
}
