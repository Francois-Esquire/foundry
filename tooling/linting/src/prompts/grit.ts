import type { Dialect, PlaceholderForm } from "@foundry/prompts";
import { STOCK_DIALECTS } from "@foundry/prompts/providers";

const RULE = (code: string) => `foundry/prompts/${code}`;

const SEGMENT = "[A-Za-z0-9](?:[\\w-]*[A-Za-z0-9])?";
const NAME = `${SEGMENT}(?::${SEGMENT})*`;
const AFTER_NAME = "(?:[^\\w:/-].*)?";
const BOUNDARY = "[\\s(\\[{<\"',;`}]";
const OPEN_TEMPLATE = "[^`]*`\\s*";
const OPEN_ARGUMENT = "[\"'`]\\s*";
const ONE_LITERAL = "(?s)(?:'.*'|\".*\"|`.*`)";
const SHELL_LINE = "!(?:[^`\\\\]|\\\\[^`]).*";

const PLACEHOLDER_PATTERNS: Readonly<Record<PlaceholderForm, string>> = {
  all: "ARGUMENTS(?:[^\\w\\[].*)?",
  indexed: "ARGUMENTS\\[\\d+\\].*",
  named: "[a-z][\\w-]*(?:[^\\w-].*)?",
  "named-upper": "[A-Z][A-Z0-9_]*(?:[^\\w-].*)?",
  positional: "\\d+(?:[^\\w].*)?",
  rest: "@.*",
};

function listed(dialect: Dialect): string {
  const names = [...(dialect.known.command as Iterable<string>)];
  return `(?:${names.join("|")})`;
}

function placeholderFor(forms: readonly PlaceholderForm[]): string {
  const body = forms.map((form) => PLACEHOLDER_PATTERNS[form]).join("|");
  return `${BOUNDARY}\\$(?:${body})`;
}

const VARIABLE = {
  literal: "\\\\\\$\\{[A-Za-z_]\\w*\\}",
  quoted: "\\$\\{[A-Za-z_]\\w*\\}",
};
const INLINE_SHELL = {
  literal: "!\\\\`[^`]*\\S[^`]*\\\\`",
  quoted: "!`[^`]*\\S[^`]*`",
};

const quoted = (text: string) => text.replace(/"/g, '\\"');
const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface Branch {
  readonly argument: string;
  readonly message: string;
  readonly template: string;
  readonly unless?: string;
}

function branches(member: string, branch: Branch): string[] {
  const report = (span: string) =>
    `register_diagnostic(span = ${span}, message = "${quoted(branch.message)}", severity = "warn")`;
  const unless = (variable: string, open: string) =>
    branch.unless === undefined
      ? ""
      : `\n    not ${variable} <: r"${quoted(`(?s)${open}${branch.unless}`)}",`;
  return [
    `  JsTemplateExpression(tag = \`$obj.${member}\`) as $t where {
    $t <: r"${quoted(branch.template)}",${unless("$t", OPEN_TEMPLATE)}
    ${report("$t")}
  }`,
    `  js"$obj.${member}($s)" where {
    $s <: r"${quoted(ONE_LITERAL)}",
    $s <: r"${quoted(branch.argument)}",${unless("$s", OPEN_ARGUMENT)}
    ${report("$s")}
  }`,
  ];
}

function file(parts: readonly string[]): string {
  return `language js\n\nor {\n${parts.join(",\n")}\n}\n`;
}

function templatePatternFor(
  dialect: Dialect,
  form: "literal" | "quoted"
): string | null {
  const parts: string[] = [];
  for (const item of dialect.notations) {
    if (item.surface !== "template") {
      continue;
    }
    if (item.kind === "argument" && item.forms && item.forms.length > 0) {
      parts.push(placeholderFor(item.forms));
    } else if (item.kind === "variable") {
      parts.push(`.*${VARIABLE[form]}.*`);
    } else if (item.kind === "shell") {
      parts.push(`.*${INLINE_SHELL[form]}.*`);
    }
  }
  if (parts.length === 0) {
    return null;
  }
  return parts.length === 1 ? (parts[0] ?? null) : `(?:${parts.join("|")})`;
}

function templateOnly(): string {
  const message = (dialect: Dialect) =>
    `${dialect.label} substitutes this notation only inside a skill or template file; in a message it is sent as literal text. (${RULE("template-only")})`;
  const anywhere = (pattern: string) => `(?s).*${pattern}`;
  const parts: string[] = [];
  for (const [member, dialect] of Object.entries(STOCK_DIALECTS)) {
    const literal = templatePatternFor(dialect, "literal");
    const quotedPattern = templatePatternFor(dialect, "quoted");
    if (literal === null || quotedPattern === null) {
      continue;
    }
    const argument =
      literal === quotedPattern
        ? anywhere(literal)
        : `(?s)(?:\`.*${literal}|["'].*${quotedPattern})`;
    parts.push(
      ...branches(member, {
        argument,
        message: message(dialect),
        template: anywhere(literal),
      })
    );
  }
  return file(parts);
}

function joinPatterns(patterns: readonly string[]): string | undefined {
  if (patterns.length === 0) {
    return undefined;
  }
  if (patterns.length === 1) {
    return patterns[0];
  }
  return `(?:${patterns.join("|")})`;
}

function commandExemptions(dialect: Dialect, rawSigil: string): string[] {
  const exemptions: string[] = [];
  for (const other of dialect.notations) {
    if (
      !other.consumes &&
      other.position === "start" &&
      other.sigil?.startsWith(rawSigil) &&
      other.sigil.length > rawSigil.length
    ) {
      exemptions.push(`${escapeRegex(other.sigil)}.*`);
    }
  }
  return exemptions;
}

function consumedSpec(
  dialect: Dialect
): { readonly pattern: string; readonly unless?: string } | null {
  const consumed: string[] = [];
  let exemptions: string[] = [];
  const command = dialect.notations.find(
    (item) => item.kind === "command" && item.consumes
  );
  if (command !== undefined) {
    const rawSigil = command.sigil ?? "/";
    const sigil = escapeRegex(rawSigil);
    if (command.known) {
      consumed.push(`${sigil}${listed(dialect)}${AFTER_NAME}`);
    } else {
      consumed.push(`${sigil}(?:${NAME})${AFTER_NAME}`);
      exemptions = commandExemptions(dialect, rawSigil);
    }
  }
  if (
    dialect.notations.some((item) => item.kind === "shell" && item.consumes)
  ) {
    consumed.push(SHELL_LINE);
  }
  const pattern = joinPatterns(consumed);
  if (pattern === undefined) {
    return null;
  }
  const unless = joinPatterns(exemptions);
  return unless === undefined ? { pattern } : { pattern, unless };
}

function consumedByHarness(): string {
  const message = (dialect: Dialect) =>
    `${dialect.label} handles this message itself; the model does not receive it. (${RULE("consumed-by-harness")})`;
  const opens = (pattern: string) => ({
    argument: `(?s)${OPEN_ARGUMENT}${pattern}`,
    template: `(?s)${OPEN_TEMPLATE}${pattern}`,
  });
  const parts: string[] = [];
  for (const [member, dialect] of Object.entries(STOCK_DIALECTS)) {
    const spec = consumedSpec(dialect);
    if (spec === null) {
      continue;
    }
    parts.push(
      ...branches(member, {
        ...opens(spec.pattern),
        message: message(dialect),
        ...(spec.unless === undefined ? {} : { unless: spec.unless }),
      })
    );
  }
  return file(parts);
}

export function gritRules(): Record<string, string> {
  return {
    "prompts-consumed-by-harness.grit": consumedByHarness(),
    "prompts-template-only.grit": templateOnly(),
  };
}
