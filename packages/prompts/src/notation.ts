import type {
  ArgumentSelector,
  InvocationKind,
  PromptReference,
  PromptReferenceKind,
} from "./reference";
import { invoked } from "./reference";

const BOUNDARY_BEFORE = /[\s([{<"',;`]/;
const NAME_SEGMENT = "[A-Za-z0-9](?:[\\w-]*[A-Za-z0-9])?";
const NAME = new RegExp(`${NAME_SEGMENT}(?::${NAME_SEGMENT})*`, "y");
const PATH = /\S+/y;
const TRAILING_PUNCTUATION: ReadonlySet<string> = new Set(".,;:!?)]}>\"'`");
const QUOTED_AGENT = /"([^"\n]+?) \(agent\)"/y;
const VARIABLE_NAME = /[A-Za-z_][\w]*/y;
const SHELL_COMMAND = /[^\n]+/y;

const ARGUMENTS_ALL = /ARGUMENTS(?![\w[])/y;
const ARGUMENTS_INDEXED = /ARGUMENTS\[(\d+)\]/y;
const ARGUMENTS_REST = /@/y;
const ARGUMENTS_POSITIONAL = /(\d+)(?!\w)/y;
const ARGUMENTS_NAMED_UPPER = /([A-Z][A-Z0-9_]*)(?![\w-])/y;
const ARGUMENTS_NAMED = /([a-z][\w-]*)(?![\w-])/y;

function execAt(
  pattern: RegExp,
  text: string,
  at: number
): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

function atBoundary(text: string, at: number): boolean {
  return at === 0 || BOUNDARY_BEFORE.test(text.charAt(at - 1));
}

function withoutTrailingPunctuation(path: string): string {
  let end = path.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(path.charAt(end - 1))) {
    end -= 1;
  }
  return path.slice(0, end);
}

function restOfLine(text: string, from: number): string | undefined {
  const newline = text.indexOf("\n", from);
  const rest = (
    newline === -1 ? text.slice(from) : text.slice(from, newline)
  ).trim();
  return rest.length > 0 ? rest : undefined;
}

export interface InvocationSpec {
  readonly id: string;
  readonly kind: InvocationKind;
  readonly known?: boolean;
  readonly position?: Notation["position"];
  readonly sigil: string;
}

function invocation(spec: InvocationSpec): Notation {
  const { sigil } = spec;
  return {
    consumes: spec.kind === "command",
    id: spec.id,
    kind: spec.kind,
    known: spec.known ?? false,
    match(text, at, context) {
      if (!(text.startsWith(sigil, at) && atBoundary(text, at))) {
        return null;
      }
      const matched = execAt(NAME, text, at + sigil.length);
      if (matched === null) {
        return null;
      }
      const [name] = matched;
      const end = matched.index + name.length;
      if (text.charAt(end) === "/") {
        return null;
      }
      if (spec.known && !context.knows(spec.kind, name)) {
        return null;
      }
      const args = context.atStart ? restOfLine(text, end) : undefined;
      return { end, reference: invoked(spec.kind, name, args) };
    },
    position: spec.position ?? "anywhere",
    sigil,
    surface: "message",
    write(reference) {
      if (reference.kind !== spec.kind) {
        return null;
      }
      const suffix =
        reference.arguments === undefined ? "" : ` ${reference.arguments}`;
      return `${sigil}${reference.name}${suffix}`;
    },
  };
}

export interface MentionSpec {
  readonly id: string;
  readonly sigil?: string;
}

function mention(spec: MentionSpec): Notation {
  const sigil = spec.sigil ?? "@";
  return {
    consumes: false,
    id: spec.id,
    kind: "file",
    match(text, at) {
      if (!(text.startsWith(sigil, at) && atBoundary(text, at))) {
        return null;
      }
      const matched = execAt(PATH, text, at + sigil.length);
      if (matched === null) {
        return null;
      }
      const path = withoutTrailingPunctuation(matched[0]);
      if (path.length === 0) {
        return null;
      }
      return {
        end: at + sigil.length + path.length,
        reference: { kind: "file", path },
      };
    },
    position: "anywhere",
    surface: "message",
    write(reference) {
      return reference.kind === "file" ? `${sigil}${reference.path}` : null;
    },
  };
}

export interface AgentMentionSpec {
  readonly id: string;
}

export interface BareAgentMentionSpec {
  readonly id: string;
  readonly known?: boolean;
}

function agentMention(spec: AgentMentionSpec): Notation {
  return {
    consumes: false,
    form: "quoted",
    id: spec.id,
    kind: "agent",
    match(text, at) {
      if (!(text.charAt(at) === "@" && atBoundary(text, at))) {
        return null;
      }
      const matched = execAt(QUOTED_AGENT, text, at + 1);
      const name = matched?.[1];
      if (matched === null || name === undefined) {
        return null;
      }
      return {
        end: at + 1 + matched[0].length,
        reference: { kind: "agent", name },
      };
    },
    position: "anywhere",
    sigil: "@",
    surface: "message",
    write(reference) {
      return reference.kind === "agent" ? `@"${reference.name} (agent)"` : null;
    },
  };
}

function bareAgentMention(spec: BareAgentMentionSpec): Notation {
  return {
    consumes: false,
    form: "bare",
    id: spec.id,
    kind: "agent",
    known: spec.known ?? false,
    match(text, at, context) {
      if (!(text.charAt(at) === "@" && atBoundary(text, at))) {
        return null;
      }
      const matched = execAt(NAME, text, at + 1);
      if (matched === null) {
        return null;
      }
      const [name] = matched;
      const end = matched.index + name.length;
      const full = execAt(PATH, text, at + 1);
      if (full === null || withoutTrailingPunctuation(full[0]) !== name) {
        return null;
      }
      if (spec.known && !context.knows("agent", name)) {
        return null;
      }
      return {
        end,
        reference: { kind: "agent", name },
      };
    },
    position: "anywhere",
    sigil: "@",
    surface: "message",
    write(reference) {
      return reference.kind === "agent" ? `@${reference.name}` : null;
    },
  };
}

export type PlaceholderForm =
  | "all"
  | "indexed"
  | "named"
  | "named-upper"
  | "positional"
  | "rest";

export interface PlaceholderSpec {
  readonly forms: readonly PlaceholderForm[];
  readonly id: string;
}

interface PlaceholderRule {
  readonly form: PlaceholderForm;
  readonly pattern: RegExp;
  select(matched: RegExpExecArray): ArgumentSelector | null;
}

const PLACEHOLDER_RULES: readonly PlaceholderRule[] = [
  { form: "all", pattern: ARGUMENTS_ALL, select: () => ({ by: "all" }) },
  {
    form: "indexed",
    pattern: ARGUMENTS_INDEXED,
    select: (matched) => positional(matched[1]),
  },
  { form: "rest", pattern: ARGUMENTS_REST, select: () => ({ by: "all" }) },
  {
    form: "positional",
    pattern: ARGUMENTS_POSITIONAL,
    select: (matched) => positional(matched[1]),
  },
  {
    form: "named-upper",
    pattern: ARGUMENTS_NAMED_UPPER,
    select: (matched) => named(matched[1]),
  },
  {
    form: "named",
    pattern: ARGUMENTS_NAMED,
    select: (matched) => named(matched[1]),
  },
];

function positional(digits: string | undefined): ArgumentSelector | null {
  return digits === undefined
    ? null
    : { by: "position", index: Number.parseInt(digits, 10) };
}

function named(name: string | undefined): ArgumentSelector | null {
  return name === undefined ? null : { by: "name", name };
}

function renderSelector(
  selector: ArgumentSelector,
  forms: readonly PlaceholderForm[]
): string | null {
  switch (selector.by) {
    case "all": {
      for (const form of forms) {
        if (form === "all") {
          return "$ARGUMENTS";
        }
        if (form === "rest") {
          return "$@";
        }
      }
      return null;
    }
    case "position":
      if (forms.includes("positional")) {
        return `$${selector.index}`;
      }
      return forms.includes("indexed") ? `$ARGUMENTS[${selector.index}]` : null;
    case "name":
      return forms.includes("named") || forms.includes("named-upper")
        ? `$${selector.name}`
        : null;
    default:
      return null;
  }
}

function placeholder(spec: PlaceholderSpec): Notation {
  const forms = [...spec.forms];
  const rules = PLACEHOLDER_RULES.filter((rule) => forms.includes(rule.form));
  return {
    consumes: false,
    forms,
    id: spec.id,
    kind: "argument",
    match(text, at) {
      if (!(text.charAt(at) === "$" && atBoundary(text, at))) {
        return null;
      }
      for (const rule of rules) {
        const matched = execAt(rule.pattern, text, at + 1);
        const selector = matched === null ? null : rule.select(matched);
        if (matched !== null && selector !== null) {
          return {
            end: at + 1 + matched[0].length,
            reference: { kind: "argument", selector },
          };
        }
      }
      return null;
    },
    position: "anywhere",
    surface: "template",
    write(reference) {
      return reference.kind === "argument"
        ? renderSelector(reference.selector, forms)
        : null;
    },
  };
}

export interface VariableSpec {
  readonly id: string;
}

function variable(spec: VariableSpec): Notation {
  const open = "${";
  return {
    consumes: false,
    id: spec.id,
    kind: "variable",
    match(text, at) {
      if (!text.startsWith(open, at)) {
        return null;
      }
      const matched = execAt(VARIABLE_NAME, text, at + open.length);
      if (matched === null) {
        return null;
      }
      const end = at + open.length + matched[0].length;
      if (text.charAt(end) !== "}") {
        return null;
      }
      return {
        end: end + 1,
        reference: { kind: "variable", name: matched[0] },
      };
    },
    position: "anywhere",
    surface: "template",
    write(reference) {
      return reference.kind === "variable" ? `\${${reference.name}}` : null;
    },
  };
}

export interface ShellSpec {
  readonly id: string;
}

function inlineShell(spec: ShellSpec): Notation {
  const open = "!`";
  return {
    consumes: false,
    id: spec.id,
    kind: "shell",
    match(text, at) {
      if (!(text.startsWith(open, at) && atBoundary(text, at))) {
        return null;
      }
      const close = text.indexOf("`", at + open.length);
      if (close === -1) {
        return null;
      }
      const body = text.slice(at + open.length, close);
      if (body.includes("\n")) {
        return null;
      }
      const command = body.trim();
      if (command.length === 0) {
        return null;
      }
      return { end: close + 1, reference: { command, kind: "shell" } };
    },
    position: "anywhere",
    sigil: "!`",
    surface: "template",
    write(reference) {
      return reference.kind === "shell" ? `!\`${reference.command}\`` : null;
    },
  };
}

function shellLine(spec: ShellSpec): Notation {
  return {
    consumes: true,
    id: spec.id,
    kind: "shell",
    match(text, at) {
      if (text.charAt(at) !== "!" || text.charAt(at + 1) === "`") {
        return null;
      }
      const matched = execAt(SHELL_COMMAND, text, at + 1);
      const command = matched?.[0].trim() ?? "";
      if (matched === null || command.length === 0) {
        return null;
      }
      return {
        end: at + 1 + matched[0].length,
        reference: { command, kind: "shell" },
      };
    },
    position: "start",
    sigil: "!",
    surface: "message",
    write(reference) {
      return reference.kind === "shell" ? `!${reference.command}` : null;
    },
  };
}

function localShellLine(spec: ShellSpec): Notation {
  return {
    consumes: true,
    id: spec.id,
    kind: "shell",
    match(text, at) {
      if (!text.startsWith("!!", at)) {
        return null;
      }
      const matched = execAt(SHELL_COMMAND, text, at + 2);
      const command = matched?.[0].trim() ?? "";
      if (matched === null || command.length === 0) {
        return null;
      }
      return {
        end: at + 2 + matched[0].length,
        reference: { command, kind: "shell" },
      };
    },
    position: "start",
    sigil: "!!",
    surface: "message",
  };
}

export interface EscapeSpec {
  readonly id: string;
  readonly sequence: string;
}

function escapeSequence(spec: EscapeSpec): Notation {
  return {
    consumes: false,
    id: spec.id,
    kind: "escape",
    match(text, at): NotationMatch | null {
      return text.startsWith(spec.sequence, at)
        ? { end: at + spec.sequence.length }
        : null;
    },
    position: "anywhere",
    sequence: spec.sequence,
    surface: "message",
  };
}

export const notation = {
  agentMention,
  bareAgentMention,
  escape: escapeSequence,
  inlineShell,
  invocation,
  localShellLine,
  mention,
  placeholder,
  shellLine,
  variable,
} as const;

export type Surface = "message" | "template";

export interface MatchContext {
  readonly atStart: boolean;
  knows(kind: PromptReferenceKind, name: string): boolean;
}

export interface NotationMatch {
  readonly end: number;
  readonly reference?: PromptReference;
}

export interface Notation {
  readonly consumes: boolean;
  readonly form?: "bare" | "quoted";
  readonly forms?: readonly PlaceholderForm[];
  readonly id: string;
  readonly kind: PromptReferenceKind | "escape";
  readonly known?: boolean;
  match(text: string, at: number, context: MatchContext): NotationMatch | null;
  readonly position: "anywhere" | "start";
  readonly sequence?: string;
  readonly sigil?: string;
  readonly surface: Surface;
  write?(reference: PromptReference): string | null;
}
