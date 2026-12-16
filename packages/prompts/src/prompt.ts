import type { Diagnostic } from "./diagnose";
import { diagnose } from "./diagnose";
import type { Dialect } from "./dialect";
import { foundry } from "./dialect";
import type { Interpolated, Interpolation, PromptSegment } from "./interpolate";
import { renderSegments } from "./interpolate";
import type { Surface } from "./notation";
import type { ReferenceToken, Token } from "./parser";
import { Parser } from "./parser";
import type {
  ArgumentSelector,
  LocatedPromptReference,
  PromptReference,
} from "./reference";
import { indefinite, nameOf, referenceOf } from "./reference";
import type { PromptNames, PromptSource } from "./source";
import { isSource, layered, namesSource } from "./source";
import type { Span } from "./spans";
import { SpanSet } from "./spans";

const PROMPT_BRAND: unique symbol = Symbol.for("@foundry/prompts/Prompt");
const NON_BLANK = /\S/;
const FOUNDRY_PARSER = new Parser(foundry);

export interface RenderOptions {
  readonly siblings?: readonly Dialect[];
  readonly sources?: PromptSource | PromptNames;
  readonly strict?: boolean;
  readonly surface?: Surface;
}

interface RenderedPromptFields {
  readonly authoring?: readonly Diagnostic[];
  readonly dialect: Dialect;
  readonly fallbacks?: readonly Interpolated[];
  readonly hostSources?: PromptSource;
  readonly siblings?: readonly Dialect[];
  readonly sources: PromptSource;
  readonly surface: Surface;
  readonly symbols?: readonly Interpolated[];
  readonly text: string;
  readonly tokens: readonly Token[];
}

export class RenderedPrompt {
  readonly dialect: Dialect;
  readonly references: readonly LocatedPromptReference[];
  readonly surface: Surface;
  readonly text: string;
  readonly tokens: readonly Token[];
  private readonly authoring: readonly Diagnostic[];
  private readonly fallbacks: readonly Interpolated[];
  private readonly hostSources: PromptSource | undefined;
  private readonly siblings: readonly Dialect[];
  private readonly sources: PromptSource;
  private readings: ReadonlyMap<Dialect, readonly Token[]> | undefined;

  constructor(fields: RenderedPromptFields) {
    const symbols = fields.symbols ?? [];
    this.dialect = fields.dialect;
    this.fallbacks = fields.fallbacks ?? [];
    this.hostSources = fields.hostSources;
    this.siblings = fields.siblings ?? [];
    this.sources = fields.sources;
    this.surface = fields.surface;
    this.text = fields.text;
    this.tokens = fields.tokens;
    this.references = locate(fields.tokens, symbols);
    this.authoring = [
      ...(fields.authoring ?? []),
      ...readBack(fields.text, fields.tokens, symbols, fields.dialect),
    ];
  }

  get diagnostics(): readonly Diagnostic[] {
    const found = [
      ...this.authoring,
      ...diagnose(this.tokens, {
        dialect: this.dialect,
        siblings: this.siblingReadings(),
        sources: this.sources,
        surface: this.surface,
      }),
      ...resolveFallbacks(this.tokens, this.fallbacks, this.sources),
    ];
    return found.sort((a, b) => a.span.start - b.span.start);
  }

  get ok(): boolean {
    return !this.diagnostics.some((item) => item.severity === "error");
  }

  toString(): string {
    return this.text;
  }

  private siblingReadings(): ReadonlyMap<Dialect, readonly Token[]> {
    if (this.hostSources !== undefined) {
      const { hostSources } = this;
      return new Map(
        this.siblings.map((sibling) => [
          sibling,
          new Parser(
            sibling,
            layered([sibling.builtins, hostSources])
          ).tokenize(this.text),
        ])
      );
    }
    this.readings ??= new Map(
      this.siblings.map((sibling) => [
        sibling,
        new Parser(sibling).tokenize(this.text),
      ])
    );
    return this.readings;
  }
}

export class PromptError extends Error {
  readonly diagnostics: readonly Diagnostic[];
  readonly prompt: RenderedPrompt;

  constructor(
    rendered: RenderedPrompt,
    diagnostics: readonly Diagnostic[] = rendered.diagnostics
  ) {
    const errors = diagnostics.filter((item) => item.severity === "error");
    super(
      `${rendered.dialect.label} prompt has ${errors.length} error${errors.length === 1 ? "" : "s"}: ${errors.map((item) => item.message).join(" ")}`
    );
    this.name = "PromptError";
    this.diagnostics = diagnostics;
    this.prompt = rendered;
  }
}

function freezeSelector(selector: ArgumentSelector): ArgumentSelector {
  if (selector.by === "all") {
    return Object.freeze({ by: "all" });
  }
  if (selector.by === "name") {
    return Object.freeze({ by: "name", name: selector.name });
  }
  return Object.freeze({ by: "position", index: selector.index });
}

function freezeReference(reference: PromptReference): PromptReference {
  // biome-ignore lint/style/useDefaultSwitchClause: All members of the discriminated union are handled; keep TypeScript exhaustiveness checking.
  switch (reference.kind) {
    case "agent":
    case "mcp":
    case "variable":
      return Object.freeze({ kind: reference.kind, name: reference.name });
    case "command":
    case "skill":
    case "template":
      return Object.freeze(
        reference.arguments === undefined
          ? { kind: reference.kind, name: reference.name }
          : {
              arguments: reference.arguments,
              kind: reference.kind,
              name: reference.name,
            }
      );
    case "file":
      return Object.freeze({ kind: "file", path: reference.path });
    case "shell":
      return Object.freeze({ command: reference.command, kind: "shell" });
    case "argument":
      return Object.freeze({
        kind: "argument",
        selector: freezeSelector(reference.selector),
      });
  }
}

function normalizeSegments(
  input: readonly PromptSegment[]
): readonly PromptSegment[] {
  const normalized: PromptSegment[] = [];
  for (const segment of input) {
    if (segment.kind === "text") {
      if (segment.text.length === 0) {
        continue;
      }
      const previous = normalized.at(-1);
      if (previous?.kind === "text") {
        normalized[normalized.length - 1] = Object.freeze({
          kind: "text",
          text: previous.text + segment.text,
        });
      } else {
        normalized.push(Object.freeze({ kind: "text", text: segment.text }));
      }
    } else {
      normalized.push(
        Object.freeze({
          kind: "reference",
          reference: freezeReference(segment.reference),
        })
      );
    }
  }
  return Object.freeze(normalized);
}

export class Prompt {
  readonly [PROMPT_BRAND] = true;
  readonly references: readonly PromptReference[];
  readonly segments: readonly PromptSegment[];
  private cachedFingerprint: string | undefined;
  private cachedText: string | undefined;

  constructor(segments: readonly PromptSegment[]) {
    this.segments = normalizeSegments(segments);
    this.references = Object.freeze(
      this.segments.flatMap((segment) =>
        segment.kind === "reference" ? [segment.reference] : []
      )
    );
  }

  get fingerprint(): string {
    this.cachedFingerprint ??= JSON.stringify(this.segments);
    return this.cachedFingerprint;
  }

  get text(): string {
    this.cachedText ??= this.render(foundry).text;
    return this.cachedText;
  }

  equals(other: Prompt): boolean {
    return this.fingerprint === other.fingerprint;
  }

  render(
    dialect: Dialect = foundry,
    options: RenderOptions = {}
  ): RenderedPrompt {
    const surface = options.surface ?? "message";
    let hostSources: PromptSource | undefined;
    if (options.sources !== undefined) {
      hostSources = isSource(options.sources)
        ? options.sources
        : namesSource(options.sources);
    }
    const sources = layered(
      hostSources === undefined
        ? [dialect.builtins]
        : [dialect.builtins, hostSources]
    );
    const { diagnostics, fallbacks, symbols, text } = renderSegments(
      dialect,
      this.segments
    );
    const siblings = (options.siblings ?? []).filter(
      (item) => item !== dialect
    );
    const rendered = new RenderedPrompt({
      authoring: diagnostics,
      dialect,
      fallbacks,
      ...(hostSources === undefined ? {} : { hostSources }),
      siblings,
      sources,
      surface,
      symbols,
      text,
      tokens: new Parser(dialect, sources).tokenize(text),
    });
    if (options.strict) {
      const found = rendered.diagnostics;
      if (found.some((item) => item.severity === "error")) {
        throw new PromptError(rendered, found);
      }
    }
    return rendered;
  }

  toString(): string {
    return this.text;
  }
}

export function isPrompt(value: unknown): value is Prompt {
  return (
    value instanceof Prompt ||
    (typeof value === "object" && value !== null && PROMPT_BRAND in value)
  );
}

function stripParsedArguments(reference: PromptReference): PromptReference {
  if (
    (reference.kind === "command" ||
      reference.kind === "skill" ||
      reference.kind === "template") &&
    reference.arguments !== undefined
  ) {
    return { kind: reference.kind, name: reference.name };
  }
  return reference;
}

function parseFoundryChunk(chunk: string, atStart: boolean): PromptSegment[] {
  if (chunk.length === 0) {
    return [];
  }
  const tokens = atStart
    ? FOUNDRY_PARSER.tokenize(chunk)
    : FOUNDRY_PARSER.tokenizeTemplate(["", chunk]);
  const segments: PromptSegment[] = [];
  for (const token of tokens) {
    if (token.kind === "hole") {
      continue;
    }
    if ("reference" in token) {
      segments.push({
        kind: "reference",
        reference: stripParsedArguments(token.reference),
      });
    } else if (token.text.length > 0) {
      segments.push({ kind: "text", text: token.text });
    }
  }
  return segments;
}

function segmentHasContent(segment: PromptSegment): boolean {
  return segment.kind === "reference" || NON_BLANK.test(segment.text);
}

function appendInterpolation(
  segments: PromptSegment[],
  value: Interpolation | undefined
): boolean {
  if (value === undefined) {
    return false;
  }
  if (isPrompt(value)) {
    let nonBlank = false;
    for (const nested of value.segments) {
      segments.push(nested);
      nonBlank = nonBlank || segmentHasContent(nested);
    }
    return nonBlank;
  }
  const reference = referenceOf(value);
  if (reference !== null) {
    segments.push({ kind: "reference", reference });
    return true;
  }
  const text = String(value);
  if (text.length === 0) {
    return false;
  }
  segments.push({ kind: "text", text });
  return NON_BLANK.test(text);
}

function buildPrompt(
  parseText: boolean,
  first: TemplateStringsArray | string,
  values: readonly Interpolation[]
): Prompt {
  if (typeof first === "string") {
    if (first.length === 0) {
      return new Prompt([]);
    }
    return new Prompt(
      parseText
        ? parseFoundryChunk(first, true)
        : [{ kind: "text", text: first }]
    );
  }
  const segments: PromptSegment[] = [];
  let seenNonBlank = false;
  for (const [index, chunk] of first.entries()) {
    if (typeof chunk !== "string") {
      throw new Error(
        "Prompt template contains an invalid escape sequence; write `\\${` for a literal `${`."
      );
    }
    if (chunk.length > 0) {
      segments.push(
        ...(parseText
          ? parseFoundryChunk(chunk, !seenNonBlank)
          : [{ kind: "text" as const, text: chunk }])
      );
      seenNonBlank = seenNonBlank || NON_BLANK.test(chunk);
    }
    if (appendInterpolation(segments, values[index])) {
      seenNonBlank = true;
    }
  }
  return new Prompt(segments);
}

export function rawPrompt(
  first: TemplateStringsArray | string,
  ...values: Interpolation[]
): Prompt {
  return buildPrompt(false, first, values);
}

export function prompt(
  strings: TemplateStringsArray,
  ...values: Interpolation[]
): Prompt;
export function prompt(text: string): Prompt;
export function prompt(
  first: TemplateStringsArray | string,
  ...values: Interpolation[]
): Prompt {
  return buildPrompt(true, first, values);
}

function locate(
  tokens: readonly Token[],
  symbols: readonly Interpolated[]
): LocatedPromptReference[] {
  const references: LocatedPromptReference[] = [];
  const symbolSpans = new SpanSet(symbols.map((symbol) => symbol.span));
  for (const token of tokens) {
    if ("reference" in token) {
      const fromSymbol = symbolSpans.contains(token.span);
      references.push({
        ...token.reference,
        notation: token.notation,
        origin: fromSymbol ? "symbol" : "text",
        span: token.span,
      });
    }
  }
  return references;
}

function readBack(
  text: string,
  tokens: readonly Token[],
  symbols: readonly Interpolated[],
  dialect: Dialect
): Diagnostic[] {
  const found: Diagnostic[] = [];
  for (const { reference, span } of symbols) {
    const read = referencesWithin(tokens, span);
    if (read.some((token) => sameReference(token.reference, reference))) {
      continue;
    }
    const written = text.slice(span.start, span.end);
    const [other] = read;
    found.push(
      other === undefined
        ? {
            code: "unsupported-reference",
            message: `${dialect.label} does not read "${written}" as a reference where it sits; it is sent as plain text.`,
            reference,
            severity: "warning",
            span,
          }
        : {
            code: "misread-reference",
            message: `${dialect.label} reads "${written}" as ${describe(other.reference)} here, not ${describe(reference)} as written.`,
            reference,
            severity: "error",
            span,
          }
    );
  }
  return found;
}

function resolveFallbacks(
  tokens: readonly Token[],
  fallbacks: readonly Interpolated[],
  sources: PromptSource
): Diagnostic[] {
  const found: Diagnostic[] = [];
  for (const { reference, span } of fallbacks) {
    const name = nameOf(reference);
    if (name === undefined) {
      continue;
    }
    if (!sources.covers(reference.kind) || sources.has(reference.kind, name)) {
      continue;
    }
    if (
      referencesWithin(tokens, span).some((token) =>
        sameReference(token.reference, reference)
      )
    ) {
      continue;
    }
    found.push({
      code: "unresolved-reference",
      message: `Unknown ${reference.kind} "${name}".`,
      reference,
      severity: "error",
      span,
    });
  }
  return found;
}

function sameSelector(a: ArgumentSelector, b: ArgumentSelector): boolean {
  if (a.by !== b.by) {
    return false;
  }
  if (a.by === "name" && b.by === "name") {
    return a.name === b.name;
  }
  if (a.by === "position" && b.by === "position") {
    return a.index === b.index;
  }
  return true;
}

function sameReference(
  read: PromptReference,
  written: PromptReference
): boolean {
  if (read.kind !== written.kind) {
    return false;
  }
  if (read.kind === "argument" && written.kind === "argument") {
    return sameSelector(read.selector, written.selector);
  }
  if (read.kind === "shell" && written.kind === "shell") {
    return read.command === written.command;
  }
  return nameOf(read) === nameOf(written);
}

function describe(reference: PromptReference): string {
  const name = nameOf(reference);
  if (name === undefined) {
    return `${indefinite(reference.kind)} ${reference.kind}`;
  }
  return `the ${reference.kind} "${name}"`;
}

function referencesWithin(
  tokens: readonly Token[],
  span: Span
): ReferenceToken[] {
  if (span.start >= span.end) {
    return [];
  }
  let low = 0;
  let high = tokens.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((tokens[middle]?.span.end ?? 0) <= span.start) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  const found: ReferenceToken[] = [];
  for (let at = low; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token === undefined || token.span.start >= span.end) {
      break;
    }
    if ("reference" in token) {
      found.push(token);
    }
  }
  return found;
}
