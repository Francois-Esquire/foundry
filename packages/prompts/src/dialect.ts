import type { Notation, Surface } from "./notation";
import type {
  ArgumentSelector,
  PromptReference,
  PromptReferenceKind,
} from "./reference";
import type { PromptSource } from "./source";
import { namesSource, type PromptNames } from "./source";

export interface WriteContext {
  readonly atStart: boolean;
  readonly surface: Surface;
}

export type FallbackRenderer = (
  reference: PromptReference,
  context: WriteContext
) => string;

export interface DialectSpec {
  readonly fallback?:
    | FallbackRenderer
    | Partial<Record<PromptReferenceKind, FallbackRenderer>>;
  readonly id: string;
  readonly known?: PromptNames;
  readonly label: string;
  readonly notations: readonly Notation[];
  readonly prose?: boolean;
}

function formatInvoked(
  label: string,
  name: string,
  args: string | undefined
): string {
  return args === undefined
    ? `${label} "${name}"`
    : `${label} "${name}" (${args})`;
}

function formatSelector(selector: ArgumentSelector): string {
  if (selector.by === "all") {
    return "arguments";
  }
  return selector.by === "name"
    ? `argument "${selector.name}"`
    : `argument ${selector.index}`;
}

export function proseFallback(reference: PromptReference): string {
  switch (reference.kind) {
    case "agent":
      return `agent "${reference.name}"`;
    case "argument":
      return formatSelector(reference.selector);
    case "command":
      return formatInvoked("command", reference.name, reference.arguments);
    case "file":
      return `\`${reference.path}\``;
    case "mcp":
      return `MCP server "${reference.name}"`;
    case "shell":
      return `\`${reference.command}\``;
    case "skill":
      return formatInvoked("skill", reference.name, reference.arguments);
    case "template":
      return formatInvoked("template", reference.name, reference.arguments);
    case "variable":
      return `\`${reference.name}\``;
    default:
      return "";
  }
}

export class Dialect {
  readonly builtins: PromptSource;
  readonly id: string;
  readonly known: PromptNames;
  readonly label: string;
  readonly notations: readonly Notation[];
  readonly prose: boolean;
  private readonly byId: ReadonlyMap<string, Notation>;
  private readonly fallback: DialectSpec["fallback"];

  constructor(spec: DialectSpec) {
    this.id = spec.id;
    this.label = spec.label;
    this.notations = spec.notations;
    this.known = spec.known ?? {};
    this.builtins = namesSource(this.known);
    this.prose = spec.prose ?? false;
    this.fallback = spec.fallback;
    this.byId = new Map(spec.notations.map((item) => [item.id, item]));
  }

  notation(id: string): Notation | undefined {
    return this.byId.get(id);
  }

  write(
    reference: PromptReference,
    context?: Partial<WriteContext>
  ): string | null {
    const atStart = context?.atStart ?? true;
    for (const item of this.notations) {
      if (item.position === "start" && !atStart) {
        continue;
      }
      const written = item.write?.(reference);
      if (written !== null && written !== undefined) {
        return written;
      }
    }
    return null;
  }

  fallbackFor(reference: PromptReference, context: WriteContext): string {
    if (typeof this.fallback === "function") {
      return this.fallback(reference, context);
    }
    const custom = this.fallback?.[reference.kind];
    return custom ? custom(reference, context) : proseFallback(reference);
  }
}

export const plain = new Dialect({
  id: "direct",
  label: "Plain text",
  notations: [],
  prose: true,
});
