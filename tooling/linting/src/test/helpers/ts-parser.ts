import type { Linter } from "eslint";
import { type Program, parseSync, visitorKeys } from "oxc-parser";

interface Position {
  readonly column: number;
  readonly line: number;
}

interface SourceLocation {
  readonly end: Position;
  readonly start: Position;
}

function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) {
      starts.push(index + 1);
    }
  }
  return starts;
}

function positionOf(starts: readonly number[], offset: number): Position {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if ((starts[mid] ?? 0) <= offset) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return { column: offset - (starts[low] ?? 0), line: low + 1 };
}

function attachLocations(
  value: unknown,
  starts: readonly number[],
  seen: WeakSet<object>
): void {
  if (typeof value !== "object" || value === null || seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      attachLocations(item, starts, seen);
    }
    return;
  }
  const node = value as Record<string, unknown>;
  if (typeof node.start === "number" && typeof node.end === "number") {
    node.range ??= [node.start, node.end];
    node.loc = {
      end: positionOf(starts, node.end),
      start: positionOf(starts, node.start),
    } satisfies SourceLocation;
  }
  for (const child of Object.values(node)) {
    attachLocations(child, starts, seen);
  }
}

function filenameOf(filePath: unknown): string {
  return typeof filePath === "string" &&
    filePath.length > 0 &&
    filePath !== "<input>"
    ? filePath
    : "file.ts";
}

function parseProgram(code: string, filePath?: unknown): Program {
  const result = parseSync(filenameOf(filePath), code, {
    astType: "ts",
    range: true,
  });
  const [firstError] = result.errors;
  if (firstError !== undefined) {
    throw new SyntaxError(firstError.message);
  }
  const starts = lineStartsOf(code);
  const ast = result.program as Program & {
    comments: typeof result.comments;
    tokens: unknown[];
  };
  ast.comments = result.comments;
  ast.tokens = [];
  attachLocations(ast, starts, new WeakSet());
  return ast;
}

export function parse(
  code: string,
  options?: { readonly filePath?: string; readonly range?: boolean }
): Program {
  return parseProgram(code, options?.filePath);
}

export const tsParser: Linter.Parser = {
  meta: {
    name: "oxc-eslint-parser",
    version: "0.0.0",
  },
  parseForESLint(code, options) {
    return {
      ast: parseProgram(
        code,
        options?.filePath
      ) as unknown as Linter.ESTreeParser extends {
        parseForESLint(code: string, options?: unknown): { ast: infer Ast };
      }
        ? Ast
        : never,
      visitorKeys,
    };
  },
};
