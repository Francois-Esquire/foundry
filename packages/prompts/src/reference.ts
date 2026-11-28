import { isReferenceable, REFERENCE } from "@foundry/core/agents";
import type { Span } from "./spans";

const PROMPT_REFERENCE: unique symbol = Symbol.for(
  "@foundry/prompts/reference"
);

function brand<T extends object>(reference: T): T {
  Object.defineProperty(reference, PROMPT_REFERENCE, {
    enumerable: false,
    value: true,
  });
  return reference;
}

export function invoked<K extends InvocationKind>(
  kind: K,
  name: string,
  args?: string
): Invoked<K> {
  const value: Invoked<K> =
    args === undefined ? { kind, name } : { arguments: args, kind, name };
  return brand(value);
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

export function isPromptReference(value: unknown): value is PromptReference {
  return (
    typeof value === "object" && value !== null && PROMPT_REFERENCE in value
  );
}

export function referenceOf(value: unknown): PromptReference | null {
  if (isReferenceable(value)) {
    return value[REFERENCE]();
  }
  return isPromptReference(value) ? value : null;
}

export const ref = {
  agent: (name: string): PromptReference => brand({ kind: "agent", name }),
  argument: (selector?: number | string): PromptReference => {
    if (selector === undefined) {
      return brand({ kind: "argument", selector: { by: "all" } });
    }
    if (typeof selector === "number") {
      return brand({
        kind: "argument",
        selector: { by: "position", index: selector },
      });
    }
    return brand({
      kind: "argument",
      selector: { by: "name", name: selector },
    });
  },
  command: (name: string, args?: string): PromptReference =>
    invoked("command", name, args),
  file: (path: string): PromptReference => brand({ kind: "file", path }),
  mcp: (name: string): PromptReference => brand({ kind: "mcp", name }),
  shell: (command: string): PromptReference =>
    brand({ command, kind: "shell" }),
  skill: (name: string, args?: string): PromptReference =>
    invoked("skill", name, args),
  template: (name: string, args?: string): PromptReference =>
    invoked("template", name, args),
  variable: (name: string): PromptReference =>
    brand({ kind: "variable", name }),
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
