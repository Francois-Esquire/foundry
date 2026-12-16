import {
  cookedToRaw,
  type Dialect,
  foundry,
  type Surface,
} from "@foundry/prompts";
import type { ESTree } from "@oxlint/plugins";

export interface PromptNode {
  readonly chunks: readonly string[];
  readonly dialect: Dialect;
  readonly frontmatter?: boolean;
  readonly surface?: Surface;
  toSource(start: number, end: number): readonly [number, number];
}

interface PromptTarget {
  readonly dialect: Dialect;
  readonly frontmatter?: boolean;
  readonly surface?: Surface;
}

interface Chunk {
  readonly cookedEnd: number;
  readonly cookedStart: number;
  readonly rawStart: number;
  readonly toRaw: (cooked: number) => number;
}

type Candidate = ESTree.CallExpression | ESTree.TaggedTemplateExpression;

function memberName(callee: ESTree.Expression): string | null {
  if (callee.type !== "MemberExpression" || callee.computed) {
    return null;
  }
  const { property } = callee;
  return property.type === "Identifier" ? property.name : null;
}

function chunkAt(chunks: readonly Chunk[], offset: number): Chunk | undefined {
  let low = 0;
  let high = chunks.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((chunks[middle]?.cookedStart ?? 0) <= offset) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  const chunk = chunks[low - 1];
  return chunk !== undefined && offset < chunk.cookedEnd ? chunk : undefined;
}

function mapping(chunks: readonly Chunk[]): PromptNode["toSource"] {
  return (start, end) => {
    const chunk = chunkAt(chunks, start) ?? chunks.at(-1);
    if (chunk === undefined) {
      return [0, 0];
    }
    return [
      chunk.rawStart + chunk.toRaw(start - chunk.cookedStart),
      chunk.rawStart + chunk.toRaw(end - chunk.cookedStart),
    ];
  };
}

function fromTemplate(
  target: PromptTarget,
  literal: ESTree.TemplateLiteral
): PromptNode | null {
  const chunks: Chunk[] = [];
  const cooked: string[] = [];
  let offset = 0;
  for (const element of literal.quasis) {
    if (element.value.cooked === null) {
      return null;
    }
    const text = element.value.cooked;
    chunks.push({
      cookedEnd: offset + text.length,
      cookedStart: offset,
      rawStart: element.range[0] + 1,
      toRaw: cookedToRaw(element.value.raw),
    });
    cooked.push(text);
    offset += text.length;
  }
  return {
    ...target,
    chunks: cooked,
    toSource: mapping(chunks),
  };
}

function fromString(
  target: PromptTarget,
  literal: ESTree.StringLiteral,
  text: string
): PromptNode {
  const raw = (
    literal.raw ?? text.slice(literal.range[0], literal.range[1])
  ).slice(1, -1);
  const chunk: Chunk = {
    cookedEnd: literal.value.length,
    cookedStart: 0,
    rawStart: literal.range[0] + 1,
    toRaw: cookedToRaw(raw),
  };
  return {
    ...target,
    chunks: [literal.value],
    toSource: mapping([chunk]),
  };
}

function dialectOf(
  dialects: Readonly<Record<string, Dialect>>,
  name: string | null
): Dialect | undefined {
  return name !== null && Object.hasOwn(dialects, name)
    ? dialects[name]
    : undefined;
}

function isPromptSkill(callee: ESTree.Expression): boolean {
  if (callee.type !== "MemberExpression" || callee.computed) {
    return false;
  }
  if (
    callee.property.type !== "Identifier" ||
    callee.property.name !== "skill"
  ) {
    return false;
  }
  const { object } = callee;
  return (
    (object.type === "Identifier" && object.name === "prompt") ||
    memberName(object) === "prompt"
  );
}

function tagTarget(
  callee: ESTree.Expression,
  dialects: Readonly<Record<string, Dialect>>,
  allowBarePrompt: boolean
): PromptTarget | undefined {
  if (isPromptSkill(callee)) {
    return { dialect: foundry, frontmatter: true, surface: "template" };
  }
  if (
    allowBarePrompt &&
    callee.type === "Identifier" &&
    callee.name === "prompt"
  ) {
    return { dialect: foundry };
  }
  const name = memberName(callee);
  if (name === "prompt") {
    return { dialect: foundry };
  }
  const dialect = dialectOf(dialects, name);
  return dialect === undefined ? undefined : { dialect };
}

export function promptOf(
  node: Candidate,
  dialects: Readonly<Record<string, Dialect>>,
  text: string
): PromptNode | null {
  if (node.type === "TaggedTemplateExpression") {
    const target = tagTarget(node.tag, dialects, true);
    return target === undefined ? null : fromTemplate(target, node.quasi);
  }
  const target = tagTarget(node.callee, dialects, false);
  const [argument] = node.arguments;
  if (
    target === undefined ||
    node.arguments.length !== 1 ||
    argument === undefined
  ) {
    return null;
  }
  if (argument.type === "TemplateLiteral") {
    return argument.expressions.length === 0
      ? fromTemplate(target, argument)
      : null;
  }
  if (argument.type === "Literal" && typeof argument.value === "string") {
    return fromString(target, argument as ESTree.StringLiteral, text);
  }
  return null;
}
