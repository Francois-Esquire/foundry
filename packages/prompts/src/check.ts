import type { Diagnostic } from "./diagnose";
import { diagnose } from "./diagnose";
import type { Dialect } from "./dialect";
import type { Surface } from "./notation";
import { Parser } from "./parser";
import type { PromptSource } from "./source";
import { isSource, layered, namesSource, type PromptNames } from "./source";

export interface CheckOptions {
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
  const hostSource = toPromptSource(options.sources);
  const sources = layered(
    hostSource === undefined
      ? [dialect.builtins]
      : [dialect.builtins, hostSource]
  );
  const tokens = new Parser(dialect, sources).tokenizeTemplate(chunks);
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
        ).tokenizeTemplate(chunks),
      ])
  );
  const found = diagnose(tokens, {
    dialect,
    siblings,
    sources,
    surface: options.surface ?? "message",
  });
  return found.sort((a, b) => a.span.start - b.span.start);
}
