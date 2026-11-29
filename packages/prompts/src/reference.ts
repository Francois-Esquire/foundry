import { isReferenceable, REFERENCE } from "@foundry/core/agents";
import type { Span } from "./spans";

const INVOCATION_KINDS: ReadonlySet<string> = new Set([
  "command",
  "skill",
  "template",
]);

export function invoked<K extends InvocationKind>(
  kind: K,
  name: string,
  args?: string
): Invoked<K> {
  return args === undefined ? { kind, name } : { arguments: args, kind, name };
}

export function nameOf(reference: PromptReference): string | undefined {
  if ("name" in reference) {
    return reference.name;
  }
  return "path" in reference ? reference.path : undefined;
}

const AN_KINDS: ReadonlySet<PromptReferenceKind> = new Set([
  "agent",
  "argument",
  "mcp",
]);

export function indefinite(kind: PromptReferenceKind): "a" | "an" {
  return AN_KINDS.has(kind) ? "an" : "a";
}

function isArgumentSelector(value: unknown): value is ArgumentSelector {
  if (typeof value !== "object" || value === null || !("by" in value)) {
    return false;
  }
  const selector = value as Record<string, unknown>;
  if (selector.by === "all") {
    return true;
  }
  if (selector.by === "name") {
    return typeof selector.name === "string";
  }
  return selector.by === "position" && typeof selector.index === "number";
}

export function isPromptReference(value: unknown): value is PromptReference {
  if (typeof value !== "object" || value === null || !("kind" in value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  const { kind } = candidate;
  if (typeof kind !== "string") {
    return false;
  }
  if (
    kind === "agent" ||
    kind === "mcp" ||
    kind === "variable" ||
    INVOCATION_KINDS.has(kind)
  ) {
    return typeof candidate.name === "string";
  }
  if (kind === "file") {
    return typeof candidate.path === "string";
  }
  if (kind === "shell") {
    return typeof candidate.command === "string";
  }
  return kind === "argument" && isArgumentSelector(candidate.selector);
}

export function referenceOf(value: unknown): PromptReference | null {
  if (isReferenceable(value)) {
    return value[REFERENCE]();
  }
  return isPromptReference(value) ? value : null;
}

export const ref = {
  agent: (name: string): PromptReference => ({ kind: "agent", name }),
  argument: (selector?: number | string): PromptReference => {
    if (selector === undefined) {
      return { kind: "argument", selector: { by: "all" } };
    }
    if (typeof selector === "number") {
      return {
        kind: "argument",
        selector: { by: "position", index: selector },
      };
    }
    return {
      kind: "argument",
      selector: { by: "name", name: selector },
    };
  },
  command: (name: string, args?: string): PromptReference =>
    invoked("command", name, args),
  file: (path: string): PromptReference => ({ kind: "file", path }),
  mcp: (name: string): PromptReference => ({ kind: "mcp", name }),
  shell: (command: string): PromptReference => ({ command, kind: "shell" }),
  skill: (name: string, args?: string): PromptReference =>
    invoked("skill", name, args),
  template: (name: string, args?: string): PromptReference =>
    invoked("template", name, args),
  variable: (name: string): PromptReference => ({ kind: "variable", name }),
} as const;

export type ArgumentSelector =
  | { readonly by: "all" }
  | { readonly by: "name"; readonly name: string }
  | { readonly by: "position"; readonly index: number };

export type InvocationKind = "command" | "skill" | "template";

export interface Invoked<K extends InvocationKind> {
  readonly arguments?: string;
  readonly kind: K;
  readonly name: string;
}

export type PromptReference =
  | { readonly kind: "agent"; readonly name: string }
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "mcp"; readonly name: string }
  | Invoked<"command">
  | Invoked<"skill">
  | Invoked<"template">
  | { readonly kind: "argument"; readonly selector: ArgumentSelector }
  | { readonly command: string; readonly kind: "shell" }
  | { readonly kind: "variable"; readonly name: string };

export type PromptReferenceKind = PromptReference["kind"];

export type LocatedPromptReference = PromptReference & {
  readonly notation: string;
  readonly origin: "symbol" | "text";
  readonly span: Span;
};
