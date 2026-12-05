import type { CompanionArtifactDraft } from "@foundry/agentic-kit/command";
import { z } from "zod";
import { type MarkdownBlock, parseBlocks } from "./blocks";

const replaceOpSchema = z.strictObject({
  block: z.string().trim().min(1),
  op: z.literal("replace"),
  text: z.string(),
});

const insertOpSchema = z.strictObject({
  after: z.string().trim().min(1),
  op: z.literal("insert"),
  text: z.string(),
});

const deleteOpSchema = z.strictObject({
  block: z.string().trim().min(1),
  op: z.literal("delete"),
});

const createOpSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  op: z.literal("create"),
  text: z.string(),
});

export const documentEditOpSchema = z.discriminatedUnion("op", [
  replaceOpSchema,
  insertOpSchema,
  deleteOpSchema,
  createOpSchema,
]);

export type DocumentEditOp = z.infer<typeof documentEditOpSchema>;

export interface DocumentChange {
  readonly after: string;
  readonly before: string;
  readonly id: string;
  readonly label: string;
  readonly range: { readonly end: number; readonly start: number };
  readonly selected: boolean;
}

export interface ResolvedDocumentOps {
  readonly changes: readonly DocumentChange[];
  readonly companions: readonly CompanionArtifactDraft[];
  readonly errors: readonly string[];
}

function rangesOverlap(
  a: { readonly end: number; readonly start: number },
  b: { readonly end: number; readonly start: number }
): boolean {
  const aEmpty = a.start === a.end;
  const bEmpty = b.start === b.end;
  if (aEmpty && bEmpty) {
    return false;
  }
  if (aEmpty) {
    return b.start < a.start && a.start < b.end;
  }
  if (bEmpty) {
    return a.start < b.start && b.start < a.end;
  }
  return a.start < b.end && b.start < a.end;
}

function blockLabel(prefix: string, block: MarkdownBlock): string {
  return block.heading
    ? `${prefix} ${block.id} (${block.heading})`
    : `${prefix} ${block.id}`;
}

function isOutsideEditableWindow(
  blockId: string,
  editableBlockIds?: ReadonlySet<string> | null
): boolean {
  return Boolean(editableBlockIds && !editableBlockIds.has(blockId));
}

function resolveReplaceOp(
  blocks: readonly MarkdownBlock[],
  blockIndexById: ReadonlyMap<string, number>,
  op: Extract<DocumentEditOp, { readonly op: "replace" }>,
  id: string,
  editableBlockIds?: ReadonlySet<string> | null
): DocumentChange | string {
  const idx = blockIndexById.get(op.block);
  const block = idx === undefined ? undefined : blocks[idx];
  if (!block) {
    return `Unknown block "${op.block}" for replace`;
  }
  if (isOutsideEditableWindow(op.block, editableBlockIds)) {
    return `Block "${op.block}" is outside the editable window shown in full`;
  }
  return {
    after: op.text,
    before: block.text,
    id,
    label: blockLabel("Replace", block),
    range: { end: block.end, start: block.start },
    selected: true,
  };
}

function resolveDeleteOp(
  baseText: string,
  blocks: readonly MarkdownBlock[],
  blockIndexById: ReadonlyMap<string, number>,
  op: Extract<DocumentEditOp, { readonly op: "delete" }>,
  id: string,
  editableBlockIds?: ReadonlySet<string> | null
): DocumentChange | string {
  const idx = blockIndexById.get(op.block);
  const block = idx === undefined ? undefined : blocks[idx];
  if (idx === undefined || !block) {
    return `Unknown block "${op.block}" for delete`;
  }
  if (isOutsideEditableWindow(op.block, editableBlockIds)) {
    return `Block "${op.block}" is outside the editable window shown in full`;
  }
  const nextBlock = blocks[idx + 1];
  const end = nextBlock ? nextBlock.start : baseText.length;
  return {
    after: "",
    before: baseText.slice(block.start, end),
    id,
    label: blockLabel("Delete", block),
    range: { end, start: block.start },
    selected: true,
  };
}

function resolveInsertOp(
  baseText: string,
  blocks: readonly MarkdownBlock[],
  blockIndexById: ReadonlyMap<string, number>,
  op: Extract<DocumentEditOp, { readonly op: "insert" }>,
  id: string,
  editableBlockIds?: ReadonlySet<string> | null
): DocumentChange | string {
  if (op.after === "start") {
    const [firstBlock] = blocks;
    if (
      editableBlockIds &&
      !(firstBlock && editableBlockIds.has(firstBlock.id))
    ) {
      return 'Insert at "start" is outside the editable window shown in full';
    }
    return {
      after: baseText.length > 0 ? `${op.text}\n\n` : op.text,
      before: "",
      id,
      label: "Insert at start",
      range: { end: 0, start: 0 },
      selected: true,
    };
  }
  const idx = blockIndexById.get(op.after);
  const anchor = idx === undefined ? undefined : blocks[idx];
  if (!anchor) {
    return `Unknown anchor block "${op.after}" for insert`;
  }
  if (isOutsideEditableWindow(op.after, editableBlockIds)) {
    return `Anchor block "${op.after}" is outside the editable window shown in full`;
  }
  return {
    after: `\n\n${op.text}`,
    before: "",
    id,
    label: blockLabel("Insert after", anchor),
    range: { end: anchor.end, start: anchor.end },
    selected: true,
  };
}

function resolveOpToChange(
  baseText: string,
  blocks: readonly MarkdownBlock[],
  blockIndexById: ReadonlyMap<string, number>,
  op: Exclude<DocumentEditOp, { readonly op: "create" }>,
  changeIndex: number,
  editableBlockIds?: ReadonlySet<string> | null
): DocumentChange | string {
  const id = `chg-${String(changeIndex)}`;
  if (op.op === "replace") {
    return resolveReplaceOp(blocks, blockIndexById, op, id, editableBlockIds);
  }
  if (op.op === "delete") {
    return resolveDeleteOp(
      baseText,
      blocks,
      blockIndexById,
      op,
      id,
      editableBlockIds
    );
  }
  return resolveInsertOp(
    baseText,
    blocks,
    blockIndexById,
    op,
    id,
    editableBlockIds
  );
}

export function resolveDocumentChanges(
  baseText: string,
  ops: readonly DocumentEditOp[],
  options?: { readonly editableBlockIds?: ReadonlySet<string> | null }
): ResolvedDocumentOps {
  const blocks = parseBlocks(baseText);
  const blockIndexById = new Map<string, number>();
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (block) {
      blockIndexById.set(block.id, index);
    }
  }

  const changes: DocumentChange[] = [];
  const companions: CompanionArtifactDraft[] = [];
  const errors: string[] = [];

  for (const op of ops) {
    if (op.op === "create") {
      companions.push({
        content: op.text,
        mime: "text/markdown",
        name: op.name,
      });
      continue;
    }

    const resolved = resolveOpToChange(
      baseText,
      blocks,
      blockIndexById,
      op,
      changes.length + 1,
      options?.editableBlockIds
    );
    if (typeof resolved === "string") {
      errors.push(resolved);
      continue;
    }
    const conflict = changes.find((existing) =>
      rangesOverlap(existing.range, resolved.range)
    );
    if (conflict) {
      errors.push(
        `${resolved.label} overlaps with earlier change (${conflict.label})`
      );
      continue;
    }
    changes.push(resolved);
  }

  return { changes, companions, errors };
}

export function createSelectionChange(
  baseText: string,
  selection: { readonly end: number; readonly start: number },
  replacement: string
): DocumentChange {
  const start = Math.max(0, Math.min(selection.start, baseText.length));
  const end = Math.max(start, Math.min(selection.end, baseText.length));
  return {
    after: replacement,
    before: baseText.slice(start, end),
    id: "chg-selection",
    label: "Replace selection",
    range: { end, start },
    selected: true,
  };
}

export function applyDocumentChanges(
  baseText: string,
  changes: readonly DocumentChange[]
): string {
  const indexed = changes
    .map((change, index) => ({ change, index }))
    .filter(({ change }) => change.selected);

  for (let i = 0; i < indexed.length; i += 1) {
    const current = indexed[i]?.change;
    if (!current) {
      continue;
    }
    if (
      current.range.start < 0 ||
      current.range.end < current.range.start ||
      current.range.end > baseText.length
    ) {
      throw new Error(`Change "${current.label}" range is out of bounds`);
    }
    for (let j = i + 1; j < indexed.length; j += 1) {
      const other = indexed[j]?.change;
      if (other && rangesOverlap(current.range, other.range)) {
        throw new Error(
          `Changes "${current.label}" and "${other.label}" overlap`
        );
      }
    }
  }

  const ordered = indexed.toSorted(
    (left, right) =>
      right.change.range.start - left.change.range.start ||
      right.change.range.end - left.change.range.end ||
      right.index - left.index
  );

  let next = baseText;
  for (const { change } of ordered) {
    next =
      next.slice(0, change.range.start) +
      change.after +
      next.slice(change.range.end);
  }
  return next;
}
