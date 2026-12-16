import { type Dialect, foundry } from "./dialect";
import { STOCK_DIALECTS } from "./dialects";
import { HIGHLIGHT_SCOPES as SCOPE } from "./highlight";
import type { Notation, PlaceholderForm } from "./notation";

type Rule = Record<string, unknown>;

const BOUNDARY = "(?<![^\\s(\\[{<\"',;`])";
const SEGMENT = "[A-Za-z0-9](?:[\\w-]*[A-Za-z0-9])?";
const NAME = `(?>${SEGMENT}(?::${SEGMENT})*)`;
const NAME_END = "(?![\\w-]*[A-Za-z0-9]|:[A-Za-z0-9])(?!/)";
const TRAILING = ".,;:!?)\\]}>";
const OPENING = "\\G\\s*";
const QUALIFIER = "((?:[$_A-Za-z][$\\w]*\\s*\\??\\.\\s*)+)";
const SCHEMA =
  "https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json";

const PLACEHOLDER_ORDER: readonly PlaceholderForm[] = [
  "all",
  "indexed",
  "rest",
  "positional",
  "named-upper",
  "named",
];

const PLACEHOLDER_TM: Readonly<Record<PlaceholderForm, string>> = {
  all: "ARGUMENTS(?![\\w\\[])",
  indexed: "ARGUMENTS\\[\\d+\\]",
  named: "[a-z][\\w-]*(?![\\w-])",
  "named-upper": "[A-Z][A-Z0-9_]*(?![\\w-])",
  positional: "\\d+(?!\\w)",
  rest: "@",
};

const escapeRegex = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const listed = (names: readonly string[]): string =>
  `(?:${names.map(escapeRegex).join("|")})${NAME_END}`;

const opening = (pattern: string, scope: string): Rule => ({
  captures: { 1: { name: scope } },
  match: `${OPENING}(${pattern})`,
});

function shellLine(closing: string): Rule {
  const char = `(?:(?!\\$\\{)(?:[^${closing}\\\\]|\\\\.))`;
  const nonBlankTail = `(?=${char}*(?!\\$\\{)[^\\s${closing}])`;
  return opening(`!(?!\\\\?\`)${nonBlankTail}${char}+`, SCOPE.shell);
}

function knownNames(
  dialect: Dialect,
  kind: "agent" | "command" | "skill" | "template"
): readonly string[] {
  const source = dialect.known[kind];
  if (source === undefined || typeof source === "function") {
    return [];
  }
  return [...source];
}

function placeholderRule(forms: readonly PlaceholderForm[]): Rule {
  const parts = PLACEHOLDER_ORDER.filter((form) => forms.includes(form)).map(
    (form) => PLACEHOLDER_TM[form]
  );
  return {
    match: `${BOUNDARY}\\$(?:${parts.join("|")})`,
    name: SCOPE.argument,
  };
}

function escapeRule(sequence: string): Rule {
  const escaped = escapeRegex(sequence);
  return {
    match: sequence === "$$" ? `${escaped}(?!\\{)` : escaped,
    name: SCOPE.escape,
  };
}

function agentRuleFor(dialect: Dialect, item: Notation): Rule | null {
  if (item.form === "quoted") {
    return { include: "#agent-mention" };
  }
  if (item.form !== "bare") {
    return null;
  }
  const names = knownNames(dialect, "agent");
  const end = `(?=[${TRAILING}"'\`]*(?:\\s|\\$\\{|$))`;
  return names.length > 0
    ? {
        match: `${BOUNDARY}@(?:${names.map(escapeRegex).join("|")})${end}`,
        name: SCOPE.agent,
      }
    : { match: `${BOUNDARY}@${NAME}${end}`, name: SCOPE.agent };
}

function invocationRuleFor(
  dialect: Dialect,
  item: Notation,
  kind: "command" | "skill" | "template"
): Rule | null {
  if (item.sigil === undefined) {
    return null;
  }
  if (kind === "skill" && item.sigil === "/" && !item.known) {
    return { include: "#slash-skill" };
  }
  const sigil = escapeRegex(item.sigil);
  const body = item.known ? listed(knownNames(dialect, kind)) : `${NAME}(?!/)`;
  return { match: `${BOUNDARY}${sigil}${body}`, name: SCOPE[kind] };
}

function messageRuleFor(dialect: Dialect, item: Notation): Rule | null {
  if (item.position === "start") {
    return null;
  }
  switch (item.kind) {
    case "escape":
      return item.sequence === undefined ? null : escapeRule(item.sequence);
    case "file":
      return { include: "#file-mention" };
    case "agent":
      return agentRuleFor(dialect, item);
    case "argument":
      return item.forms && item.forms.length > 0
        ? placeholderRule(item.forms)
        : null;
    case "command":
    case "skill":
    case "template":
      return invocationRuleFor(dialect, item, item.kind);
    default:
      return null;
  }
}

function openingRulesFor(dialect: Dialect, closing: string): Rule[] {
  const rules: Rule[] = [];
  let hasShellLine = false;
  for (const item of dialect.notations) {
    if (item.position !== "start") {
      continue;
    }
    if (item.kind === "shell" && item.consumes) {
      if (!hasShellLine) {
        hasShellLine = true;
        rules.push(shellLine(closing));
      }
      continue;
    }
    if (
      (item.kind === "command" ||
        item.kind === "skill" ||
        item.kind === "template") &&
      item.sigil !== undefined
    ) {
      const sigil = escapeRegex(item.sigil);
      const body = item.known
        ? listed(knownNames(dialect, item.kind))
        : `${NAME}(?!/)`;
      rules.push(opening(`${sigil}${body}`, SCOPE[item.kind]));
    }
  }
  return rules;
}

function templateRulesFor(dialect: Dialect): {
  readonly literal: Rule[];
  readonly quoted: Rule[];
  readonly standalone: Rule[];
} {
  const literal: Rule[] = [];
  const quoted: Rule[] = [];
  const standalone: Rule[] = [];
  for (const item of dialect.notations) {
    if (item.surface !== "template") {
      continue;
    }
    if (item.kind === "variable") {
      literal.push({ include: "text.prompt#escaped-variable" });
      quoted.push({ include: "text.prompt#variable" });
      standalone.push({ include: "#variable" });
    } else if (item.kind === "shell") {
      literal.push({ include: "text.prompt#escaped-inline-shell" });
      quoted.push({ include: "text.prompt#inline-shell" });
      standalone.push({ include: "#inline-shell" });
    }
  }
  return { literal, quoted, standalone };
}

interface GrammarEntry {
  readonly bareTemplate?: boolean;
  readonly dialect: Dialect;
  readonly member: string;
}

const GRAMMAR_ENTRIES: readonly GrammarEntry[] = [
  ...Object.entries(STOCK_DIALECTS).map(([member, dialect]) => ({
    dialect,
    member,
  })),
  { bareTemplate: true, dialect: foundry, member: "prompt" },
].sort((a, b) => a.dialect.id.localeCompare(b.dialect.id));

function buildPromptGrammar() {
  const repository: Record<string, Rule> = {
    "agent-mention": {
      match: `${BOUNDARY}@"[^"]+? \\(agent\\)"`,
      name: SCOPE.agent,
    },
    "escaped-inline-shell": {
      match: `${BOUNDARY}!\\\\\`(?:(?!\\s*+(?:\\\\\\\\)*+\\\\\`)[^\`]*+(?<=\\\\)\`|[^\`]*+(?<!\\\\)\`(?:[^\`\\\\]|\\\\[^\`])*+\\\\\`)`,
      name: SCOPE.shell,
    },
    "escaped-variable": {
      match: "\\\\\\$\\{[A-Za-z_]\\w*\\}",
      name: SCOPE.variable,
    },
    "file-mention": {
      match: `${BOUNDARY}@(?:(?!\\$\\{)[^\\s\`"'])*?(?:(?!\\$\\{)[^\\s\`"'${TRAILING}])(?=[${TRAILING}]*(?:[\\s\`"']|\\$\\{|$))`,
      name: SCOPE.file,
    },
    "inline-shell": {
      match: `${BOUNDARY}!\`\\s*+[^\\s\`][^\`]*+\``,
      name: SCOPE.shell,
    },
    "slash-skill": {
      match: `${BOUNDARY}/${NAME}(?!/)`,
      name: SCOPE.skill,
    },
    variable: { match: "\\$\\{[A-Za-z_]\\w*\\}", name: SCOPE.variable },
  };

  for (const { dialect } of GRAMMAR_ENTRIES) {
    const messagePatterns = dialect.notations
      .map((item) => messageRuleFor(dialect, item))
      .filter((rule): rule is Rule => rule !== null);
    if (messagePatterns.length > 0) {
      repository[`${dialect.id}-message`] = { patterns: messagePatterns };
    }
    const { standalone } = templateRulesFor(dialect);
    if (standalone.length > 0) {
      repository[`${dialect.id}-template`] = {
        patterns: [
          ...(messagePatterns.length > 0
            ? [{ include: `#${dialect.id}-message` }]
            : []),
          ...standalone,
        ],
      };
    }
  }

  return {
    $schema: SCHEMA,
    name: "Prompt",
    patterns: [{ include: "#claude-code-template" }],
    repository,
    scopeName: "text.prompt",
  };
}

export const promptGrammar = buildPromptGrammar();

function buildTypescriptInjection() {
  const unescapedBacktick = "(?=(?<!\\\\)(?:\\\\\\\\)*`)";
  const frontmatterPatterns: Rule[] = [
    { include: "#escape" },
    { include: "source.ts#template-substitution-element" },
  ];
  const repository: Record<string, Rule> = {
    escape: {
      match: "\\\\(?:x[0-9A-Fa-f]{2}|u\\{[0-9A-Fa-f]+\\}|u[0-9A-Fa-f]{4}|.)",
      name: "constant.character.escape.ts",
    },
    "frontmatter-block": {
      begin: "^---[ \\t]*$",
      beginCaptures: {
        0: { name: "punctuation.definition.frontmatter.yaml" },
      },
      end: `^---[ \\t]*$|${unescapedBacktick}`,
      endCaptures: {
        0: { name: "punctuation.definition.frontmatter.yaml" },
      },
      name: "meta.embedded.block.frontmatter.yaml",
      patterns: frontmatterPatterns,
    },
    "frontmatter-inline": {
      begin: "\\G---[ \\t]*$",
      beginCaptures: {
        0: { name: "punctuation.definition.frontmatter.yaml" },
      },
      end: `^---[ \\t]*$|${unescapedBacktick}`,
      endCaptures: {
        0: { name: "punctuation.definition.frontmatter.yaml" },
      },
      name: "meta.embedded.block.frontmatter.yaml",
      patterns: frontmatterPatterns,
    },
    "frontmatter-leading": {
      applyEndPatternLast: 1,
      begin: "\\G[ \\t]*$",
      end: `(?<=^---[ \\t]*)|(?=\\S)|${unescapedBacktick}`,
      patterns: [{ include: "#frontmatter-block" }],
    },
  };
  const patterns: Rule[] = [];
  const foundryTemplate = templateRulesFor(foundry);
  const skillTemplatePatterns: Rule[] = [
    { include: "#frontmatter-inline" },
    { include: "#frontmatter-leading" },
    ...openingRulesFor(foundry, "`"),
    ...foundryTemplate.literal,
    { include: "#escape" },
    { include: "source.ts#template-substitution-element" },
    { include: "text.prompt#foundry-message" },
  ];
  repository["foundry-skill-template"] = {
    begin: `(?:\\b${QUALIFIER}|\\b)(prompt)\\s*\\.\\s*(skill)\\s*(\`)`,
    beginCaptures: {
      1: { name: "variable.other.object.ts" },
      2: { name: "variable.other.object.ts" },
      3: { name: "entity.name.function.tagged-template.ts" },
      4: {
        name: "string.template.ts punctuation.definition.string.template.begin.ts",
      },
    },
    contentName: "string.template.ts meta.prompt.foundry.skill",
    end: "`",
    endCaptures: {
      0: {
        name: "string.template.ts punctuation.definition.string.template.end.ts",
      },
    },
    patterns: skillTemplatePatterns,
  };
  repository["foundry-skill-call-template"] = {
    begin: `(?:\\b${QUALIFIER}|\\b)(prompt)\\s*\\.\\s*(skill)\\s*(\\()\\s*(\`)`,
    beginCaptures: {
      1: { name: "variable.other.object.ts" },
      2: { name: "variable.other.object.ts" },
      3: { name: "entity.name.function.ts" },
      4: { name: "meta.brace.round.ts" },
      5: {
        name: "string.template.ts punctuation.definition.string.template.begin.ts",
      },
    },
    contentName: "string.template.ts meta.prompt.foundry.skill",
    end: "`",
    endCaptures: {
      0: {
        name: "string.template.ts punctuation.definition.string.template.end.ts",
      },
    },
    patterns: skillTemplatePatterns,
  };
  repository["foundry-skill-call"] = {
    begin: `(?:\\b${QUALIFIER}|\\b)(prompt)\\s*\\.\\s*(skill)\\s*(\\()\\s*(["'])`,
    beginCaptures: {
      1: { name: "variable.other.object.ts" },
      2: { name: "variable.other.object.ts" },
      3: { name: "entity.name.function.ts" },
      4: { name: "meta.brace.round.ts" },
      5: { name: "string.quoted.ts punctuation.definition.string.begin.ts" },
    },
    contentName: "string.quoted.ts meta.prompt.foundry.skill",
    end: "\\5",
    endCaptures: {
      0: { name: "string.quoted.ts punctuation.definition.string.end.ts" },
    },
    patterns: [
      ...openingRulesFor(foundry, "\"'"),
      ...foundryTemplate.quoted,
      { include: "#escape" },
      { include: "text.prompt#foundry-message" },
    ],
  };
  patterns.push(
    { include: "#foundry-skill-template" },
    { include: "#foundry-skill-call-template" },
    { include: "#foundry-skill-call" }
  );
  for (const { bareTemplate, dialect, member } of GRAMMAR_ENTRIES) {
    const { id } = dialect;
    const prefix = bareTemplate ? `(?:\\b${QUALIFIER}|\\b)` : `\\b${QUALIFIER}`;
    const hasMessage = `${id}-message` in promptGrammar.repository;
    const messageRules = hasMessage
      ? [{ include: `text.prompt#${id}-message` }]
      : [];
    const template = templateRulesFor(dialect);
    repository[`${id}-template`] = {
      begin: `${prefix}(${member})\\s*(\`)`,
      beginCaptures: {
        1: { name: "variable.other.object.ts" },
        2: { name: "entity.name.function.tagged-template.ts" },
        3: {
          name: "string.template.ts punctuation.definition.string.template.begin.ts",
        },
      },
      contentName: `string.template.ts meta.prompt.${id}`,
      end: "`",
      endCaptures: {
        0: {
          name: "string.template.ts punctuation.definition.string.template.end.ts",
        },
      },
      patterns: [
        ...openingRulesFor(dialect, "`"),
        ...template.literal,
        { include: "#escape" },
        { include: "source.ts#template-substitution-element" },
        ...messageRules,
      ],
    };
    repository[`${id}-call`] = {
      begin: `${prefix}(${member})\\s*(\\()\\s*(["'])`,
      beginCaptures: {
        1: { name: "variable.other.object.ts" },
        2: { name: "entity.name.function.ts" },
        3: { name: "meta.brace.round.ts" },
        4: { name: "string.quoted.ts punctuation.definition.string.begin.ts" },
      },
      contentName: `string.quoted.ts meta.prompt.${id}`,
      end: "\\4",
      endCaptures: {
        0: { name: "string.quoted.ts punctuation.definition.string.end.ts" },
      },
      patterns: [
        ...openingRulesFor(dialect, "\"'"),
        ...template.quoted,
        { include: "#escape" },
        ...messageRules,
      ],
    };
    patterns.push({ include: `#${id}-template` }, { include: `#${id}-call` });
  }
  return {
    $schema: SCHEMA,
    injectionSelector: "L:source -comment -(string -meta.embedded)",
    injectTo: ["source.ts", "source.tsx", "source.js", "source.js.jsx"],
    name: "inline.prompts.typescript",
    patterns,
    repository,
    scopeName: "inline.prompts.typescript",
  };
}

export const typescriptInjection = buildTypescriptInjection();

export const markdownInjection = {
  $schema: SCHEMA,
  injectionSelector:
    "L:text.html.markdown.prompt -comment -markup.fenced_code -markup.raw -markup.inline.raw -markup.underline.link -meta.embedded",
  injectTo: ["text.html.markdown.prompt"],
  name: "inline.prompts.markdown",
  patterns: [{ include: "text.prompt#claude-code-template" }],
  repository: {},
  scopeName: "inline.prompts.markdown",
};
