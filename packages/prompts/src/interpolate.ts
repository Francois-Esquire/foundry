import type { Referenceable } from "@foundry/core/agents";
import type { Diagnostic } from "./diagnose";
import type { Dialect, WriteContext } from "./dialect";
import type { Surface } from "./notation";
import type { Prompt, RenderedPrompt } from "./prompt";
import type { PromptReference } from "./reference";
import { indefinite } from "./reference";
import type { Span } from "./spans";

const NON_BLANK = /\S/;

export type PromptSegment =
  | { readonly kind: "reference"; readonly reference: PromptReference }
  | { readonly kind: "text"; readonly text: string };

export interface Interpolated {
  readonly reference: PromptReference;
  readonly span: Span;
}

export interface RenderedSegments {
  readonly diagnostics: Diagnostic[];
  readonly fallbacks: Interpolated[];
  readonly symbols: Interpolated[];
  readonly text: string;
}

export function renderSegments(
  dialect: Dialect,
  segments: readonly PromptSegment[],
  surface: Surface
): RenderedSegments {
  const parts: string[] = [];
  const diagnostics: Diagnostic[] = [];
  const symbols: Interpolated[] = [];
  const fallbacks: Interpolated[] = [];
  let length = 0;
  let seenNonBlank = false;

  const append = (piece: string) => {
    parts.push(piece);
    length += piece.length;
    if (!seenNonBlank && NON_BLANK.test(piece)) {
      seenNonBlank = true;
    }
  };

  for (const segment of segments) {
    if (segment.kind === "text") {
      append(segment.text);
      continue;
    }
    const { reference } = segment;
    const context: WriteContext = { atStart: !seenNonBlank, surface };
    const written = dialect.write(reference, context);
    if (written !== null) {
      symbols.push({
        reference,
        span: { end: length + written.length, start: length },
      });
      append(written);
      continue;
    }
    const fallback = dialect.fallbackFor(reference, context);
    const span: Span = { end: length + fallback.length, start: length };
    fallbacks.push({ reference, span });
    if (!dialect.prose) {
      const article = indefinite(reference.kind);
      const startOnly =
        !context.atStart &&
        dialect.write(reference, { atStart: true, surface }) !== null;
      diagnostics.push({
        code: "unsupported-reference",
        message: startOnly
          ? `${dialect.label} only reads ${article} ${reference.kind} reference at the start of a prompt; "${fallback}" was written as plain text.`
          : `${dialect.label} has no notation for ${article} ${reference.kind} reference; "${fallback}" was written as plain text.`,
        reference,
        severity: "warning",
        span,
      });
    }
    append(fallback);
  }

  return { diagnostics, fallbacks, symbols, text: parts.join("") };
}

export type Interpolation =
  | Prompt
  | PromptReference
  | Referenceable
  | RenderedPrompt
  | number
  | string;
