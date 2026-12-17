import type { Diagnostic } from "./diagnose";
import { diagnose } from "./diagnose";
import type { Dialect } from "./dialect";
import { frontmatterInChunks } from "./frontmatter";
import type { Surface } from "./notation";
import { Parser } from "./parser";
import type { PromptSource } from "./source";
import { isSource, layered, namesSource, type PromptNames } from "./source";

export interface CheckOptions {
  readonly frontmatter?: boolean;
  readonly siblings?: readonly Dialect[];
  readonly sources?: PromptSource | PromptNames;
  readonly surface?: Surface;
}

function toPromptSource(
  input: PromptSource | PromptNames | undefined
): PromptSource | undefined {
  if (input === undefined) {
    return undefined;
  }
  return isSource(input) ? input : namesSource(input);
}

export function check(
  dialect: Dialect,
  chunks: readonly string[],
  options: CheckOptions = {}
): Diagnostic[] {
  const fm = options.frontmatter ? frontmatterInChunks(chunks) : null;
  let bodyStart = 0;
  let effectiveChunks: readonly string[] = chunks;
  if (fm !== null) {
    for (let i = 0; i < fm.bodyChunkIndex; i += 1) {
      bodyStart += chunks[i]?.length ?? 0;
    }
    bodyStart += fm.bodyOffsetInChunk;
    effectiveChunks = [
      chunks[fm.bodyChunkIndex]?.slice(fm.bodyOffsetInChunk) ?? "",
      ...chunks.slice(fm.bodyChunkIndex + 1),
    ];
  }
  const hostSource = toPromptSource(options.sources);
  const sources = layered(
    hostSource === undefined
      ? [dialect.builtins]
      : [dialect.builtins, hostSource]
  );
  const tokens = new Parser(dialect, sources).tokenizeTemplate(effectiveChunks);
  const siblings = new Map(
    (options.siblings ?? [])
      .filter((item) => item !== dialect)
      .map((sibling) => [
        sibling,
        new Parser(
          sibling,
          hostSource === undefined
            ? sibling.builtins
            : layered([sibling.builtins, hostSource])
        ).tokenizeTemplate(effectiveChunks),
      ])
  );
  const found = diagnose(tokens, {
    dialect,
    siblings,
    sources,
    surface: options.surface ?? "message",
  });
  const shifted =
    bodyStart > 0
      ? found.map((item) => ({
          ...item,
          span: {
            end: item.span.end + bodyStart,
            start: item.span.start + bodyStart,
          },
        }))
      : found;
  return shifted.sort((a, b) => a.span.start - b.span.start);
}
