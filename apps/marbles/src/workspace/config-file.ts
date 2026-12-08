import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  isModulePath,
  isSourceDirectory,
  sourceIndexFile,
} from "~/workspace/source";
import {
  type IndexConfigOverrides,
  renderIndexConfig,
} from "~/workspace/templates";

type ConfigValueSource = "workspace" | "global" | "default";

interface ResolvedBooleanSetting {
  readonly source: ConfigValueSource;
  readonly value: boolean;
}

interface WorkspaceConfigDefaults {
  readonly sandbox?: boolean;
  readonly worktree?: boolean;
}

export interface InspectWorkspaceConfigOptions {
  readonly configPath: string;
  readonly globalDefaults?: WorkspaceConfigDefaults;
  readonly workspaceName: string;
}

interface WorkspaceConfigOverrides {
  readonly sandbox?: boolean;
  readonly worktree?: boolean;
}

export interface WorkspaceConfigInspection {
  readonly configPath: string;
  readonly editable: boolean;
  readonly editableReason?: string;
  readonly exists: boolean;
  readonly indexPath: string | null;
  readonly overrides: WorkspaceConfigOverrides;
  readonly sandbox: ResolvedBooleanSetting;
  readonly workspaceName: string;
  readonly worktree: ResolvedBooleanSetting;
}

type BooleanSettingPatch = boolean | "inherit";

export interface WorkspaceConfigPatch {
  readonly sandbox?: BooleanSettingPatch;
  readonly worktree?: BooleanSettingPatch;
}

export interface UpdateWorkspaceConfigResult {
  readonly created: boolean;
  readonly path: string;
}

type ManagedKey = "sandbox" | "worktree";

const MANAGED_KEYS: readonly ManagedKey[] = ["sandbox", "worktree"];
const INDEX_BASENAMES = new Set([
  "index.ts",
  "index.mts",
  "index.cts",
  "index.tsx",
  "index.js",
  "index.mjs",
  "index.cjs",
  "index.jsx",
]);
const IDENTIFIER_START = /[A-Za-z_$]/;
const IDENTIFIER_PART = /[A-Za-z0-9_$]/;
const WHITESPACE = /\s/;
const HORIZONTAL_WHITESPACE = /^[ \t]*$/;
const TRAILING_LINE_TRIVIA = /^[ \t]*(?:\/\/[^\r\n]*)?$/;
const LINE_INDENT = /^[ \t]*/;

export function workspaceIndexPath(configPath: string): string | null {
  const absolute = resolve(configPath);
  if (isSourceDirectory(absolute) || !isModulePath(absolute)) {
    return sourceIndexFile(absolute) ?? join(absolute, "index.ts");
  }
  return INDEX_BASENAMES.has(basename(absolute)) ? absolute : null;
}

export function inspectWorkspaceConfig(
  options: InspectWorkspaceConfigOptions
): WorkspaceConfigInspection {
  const { configPath, globalDefaults, workspaceName } = options;
  const indexPath = workspaceIndexPath(configPath);
  if (indexPath === null) {
    return {
      configPath,
      editable: false,
      editableReason:
        "Single-file sources do not have a workspace index.ts config file.",
      exists: false,
      indexPath: null,
      overrides: {},
      sandbox: resolveBoolean(undefined, globalDefaults?.sandbox),
      workspaceName,
      worktree: resolveBoolean(undefined, globalDefaults?.worktree),
    };
  }
  if (!existsSync(indexPath)) {
    return {
      configPath,
      editable: true,
      exists: false,
      indexPath,
      overrides: {},
      sandbox: resolveBoolean(undefined, globalDefaults?.sandbox),
      workspaceName,
      worktree: resolveBoolean(undefined, globalDefaults?.worktree),
    };
  }
  const source = readFileSync(indexPath, "utf8");
  const parsed = parseConfigSource(source);
  return {
    configPath,
    editable: parsed.editable,
    ...(parsed.editable ? {} : { editableReason: parsed.reason }),
    exists: true,
    indexPath,
    overrides: parsed.overrides,
    sandbox: resolveBoolean(parsed.overrides.sandbox, globalDefaults?.sandbox),
    workspaceName,
    worktree: resolveBoolean(
      parsed.overrides.worktree,
      globalDefaults?.worktree
    ),
  };
}

export async function updateWorkspaceConfig(
  configPath: string,
  patch: WorkspaceConfigPatch
): Promise<UpdateWorkspaceConfigResult> {
  const indexPath = workspaceIndexPath(configPath);
  if (indexPath === null) {
    throw new Error(
      `Cannot update workspace config for single-file source: ${configPath}`
    );
  }
  if (!existsSync(indexPath)) {
    const overrides: IndexConfigOverrides = {
      ...(typeof patch.sandbox === "boolean" ? { sandbox: patch.sandbox } : {}),
      ...(typeof patch.worktree === "boolean"
        ? { worktree: patch.worktree }
        : {}),
    };
    await mkdir(dirname(indexPath), { recursive: true });
    await writeFile(indexPath, renderIndexConfig(overrides), "utf8");
    return { created: true, path: indexPath };
  }

  let currentSource = await readFile(indexPath, "utf8");
  const initial = parseConfigSource(currentSource);
  if (!initial.editable) {
    throw new Error(`Cannot update ${indexPath}: ${initial.reason}`);
  }
  if (patch.sandbox === undefined && patch.worktree === undefined) {
    return { created: false, path: indexPath };
  }

  for (const key of MANAGED_KEYS) {
    const nextValue = patch[key];
    if (nextValue !== undefined) {
      currentSource = applySingleKeyPatch(currentSource, key, nextValue);
    }
  }
  await writeFile(indexPath, currentSource, "utf8");
  return { created: false, path: indexPath };
}

function resolveBoolean(
  workspaceValue: boolean | undefined,
  globalValue: boolean | undefined
): ResolvedBooleanSetting {
  if (workspaceValue !== undefined) {
    return { source: "workspace", value: workspaceValue };
  }
  if (globalValue !== undefined) {
    return { source: "global", value: globalValue };
  }
  return { source: "default", value: false };
}

interface ObjectSpan {
  readonly closeBrace: number;
  readonly openBrace: number;
}

interface ParsedProperty {
  readonly commaIndex?: number;
  readonly entryStart: number;
  readonly key: string;
  readonly kind: "boolean" | "non-boolean";
  readonly value?: boolean;
  readonly valueEnd: number;
  readonly valueStart: number;
}

type ParsedConfigObject =
  | {
      readonly editable: true;
      readonly overrides: WorkspaceConfigOverrides;
      readonly properties: readonly ParsedProperty[];
      readonly span: ObjectSpan;
    }
  | {
      readonly editable: false;
      readonly overrides: WorkspaceConfigOverrides;
      readonly reason: string;
    };

function parseConfigSource(source: string): ParsedConfigObject {
  const located = findDefaultExportObject(source);
  if (located.kind === "error") {
    return { editable: false, overrides: {}, reason: located.reason };
  }
  const { hasSpread, properties } = parseObjectProperties(source, located.span);
  const analysis = analyzeManagedProperties(properties);
  if (hasSpread) {
    return {
      editable: false,
      overrides: analysis.overrides,
      reason:
        "Config object uses spread syntax and cannot be edited automatically.",
    };
  }
  if (analysis.problem !== undefined) {
    return {
      editable: false,
      overrides: analysis.overrides,
      reason: analysis.problem,
    };
  }
  return {
    editable: true,
    overrides: analysis.overrides,
    properties,
    span: located.span,
  };
}

function analyzeManagedProperties(properties: readonly ParsedProperty[]): {
  readonly overrides: WorkspaceConfigOverrides;
  readonly problem?: string;
} {
  let sandbox: boolean | undefined;
  let worktree: boolean | undefined;
  const seen = new Set<ManagedKey>();
  const nonBoolean: ManagedKey[] = [];
  let duplicate: ManagedKey | undefined;

  for (const prop of properties) {
    if (prop.key !== "sandbox" && prop.key !== "worktree") {
      continue;
    }
    if (seen.has(prop.key)) {
      duplicate = prop.key;
      continue;
    }
    seen.add(prop.key);
    if (prop.kind === "boolean" && prop.value !== undefined) {
      if (prop.key === "sandbox") {
        sandbox = prop.value;
      } else {
        worktree = prop.value;
      }
    } else {
      nonBoolean.push(prop.key);
    }
  }

  const overrides: WorkspaceConfigOverrides = {
    ...(sandbox === undefined ? {} : { sandbox }),
    ...(worktree === undefined ? {} : { worktree }),
  };

  if (duplicate !== undefined) {
    return {
      overrides,
      problem: `Duplicate "${duplicate}" property in config object; edit the file directly.`,
    };
  }
  if (nonBoolean.length > 0) {
    const label = nonBoolean.join(" and ");
    return {
      overrides,
      problem: `${label} uses a non-boolean configuration; edit the file directly.`,
    };
  }
  return { overrides };
}

function skipNonIdentifierToken(
  source: string,
  index: number
): number | undefined {
  const ch = source[index];
  if (ch === "'" || ch === '"') {
    return scanString(source, index);
  }
  if (ch === "`") {
    return scanTemplate(source, index);
  }
  return trySkipBalanced(source, index);
}

function findDefaultExportObject(
  source: string
):
  | { readonly kind: "ok"; readonly span: ObjectSpan }
  | { readonly kind: "error"; readonly reason: string } {
  let i = 0;
  while (i < source.length) {
    i = skipTrivia(source, i);
    if (i >= source.length) {
      break;
    }
    const skipped = skipNonIdentifierToken(source, i);
    if (skipped === -1) {
      return {
        kind: "error",
        reason: "Config file has unbalanced delimiters.",
      };
    }
    if (skipped !== undefined) {
      i = skipped;
      continue;
    }
    const ident = scanIdentifier(source, i);
    if (ident === undefined) {
      i += 1;
      continue;
    }
    if (ident.value === "export") {
      const nextIdent = scanIdentifier(source, skipTrivia(source, ident.end));
      if (nextIdent?.value === "default") {
        return parseDefaultExportExpression(source, nextIdent.end);
      }
    }
    i = ident.end;
  }
  return {
    kind: "error",
    reason:
      "Config file does not have a static default export (defineConfig({ ... }) or object literal).",
  };
}

function parseDefaultExportExpression(
  source: string,
  afterDefault: number
):
  | { readonly kind: "ok"; readonly span: ObjectSpan }
  | { readonly kind: "error"; readonly reason: string } {
  const pos = skipTrivia(source, afterDefault);
  if (source[pos] === "{") {
    const closeBrace = scanBalanced(source, pos, "{", "}");
    if (closeBrace === -1) {
      return {
        kind: "error",
        reason: "Default export object literal has unbalanced braces.",
      };
    }
    return { kind: "ok", span: { closeBrace, openBrace: pos } };
  }
  const fn = scanIdentifier(source, pos);
  if (fn?.value === "defineConfig") {
    return parseDefineConfigCall(source, fn.end);
  }
  return {
    kind: "error",
    reason:
      "Default export is not a static defineConfig({ ... }) or object literal.",
  };
}

function parseDefineConfigCall(
  source: string,
  afterFn: number
):
  | { readonly kind: "ok"; readonly span: ObjectSpan }
  | { readonly kind: "error"; readonly reason: string } {
  const openParen = skipTrivia(source, afterFn);
  if (source[openParen] !== "(") {
    return {
      kind: "error",
      reason:
        "Default export defineConfig is not called with an object literal.",
    };
  }
  const argStart = skipTrivia(source, openParen + 1);
  if (source[argStart] !== "{") {
    return {
      kind: "error",
      reason: "defineConfig() argument is not a static object literal.",
    };
  }
  const closeBrace = scanBalanced(source, argStart, "{", "}");
  if (closeBrace === -1) {
    return {
      kind: "error",
      reason: "defineConfig() object literal has unbalanced braces.",
    };
  }
  let afterObj = skipTrivia(source, closeBrace + 1);
  if (source[afterObj] === ",") {
    afterObj = skipTrivia(source, afterObj + 1);
  }
  if (source[afterObj] !== ")") {
    return {
      kind: "error",
      reason: "defineConfig() call has unexpected extra arguments or syntax.",
    };
  }
  return { kind: "ok", span: { closeBrace, openBrace: argStart } };
}

function parseObjectProperties(
  source: string,
  span: ObjectSpan
): {
  readonly hasSpread: boolean;
  readonly properties: readonly ParsedProperty[];
} {
  const properties: ParsedProperty[] = [];
  let hasSpread = false;
  let i = span.openBrace + 1;

  while (i < span.closeBrace) {
    i = skipTrivia(source, i);
    if (i >= span.closeBrace) {
      break;
    }
    if (source.startsWith("...", i)) {
      hasSpread = true;
      i = scanUntilEntryEnd(source, i + 3, span.closeBrace).nextIndex;
      continue;
    }
    const parsed = parseSingleProperty(source, i, span.closeBrace);
    if (parsed.property !== undefined) {
      properties.push(parsed.property);
    }
    i = parsed.nextIndex;
  }

  return { hasSpread, properties };
}

function parseSingleProperty(
  source: string,
  entryStart: number,
  closeBrace: number
): {
  readonly nextIndex: number;
  readonly property?: ParsedProperty;
} {
  const keyInfo = scanPropertyKey(source, entryStart);
  if (keyInfo === undefined) {
    return {
      nextIndex: scanUntilEntryEnd(source, entryStart, closeBrace).nextIndex,
    };
  }
  const afterKey = skipTrivia(source, keyInfo.end);
  if (source[afterKey] === ":") {
    const valueStart = skipTrivia(source, afterKey + 1);
    const scanned = scanUntilEntryEnd(source, valueStart, closeBrace);
    const rawValue = source.slice(valueStart, scanned.valueEnd);
    const property: ParsedProperty =
      rawValue === "true" || rawValue === "false"
        ? {
            ...(scanned.commaIndex === undefined
              ? {}
              : { commaIndex: scanned.commaIndex }),
            entryStart,
            key: keyInfo.key,
            kind: "boolean",
            value: rawValue === "true",
            valueEnd: scanned.valueEnd,
            valueStart,
          }
        : {
            ...(scanned.commaIndex === undefined
              ? {}
              : { commaIndex: scanned.commaIndex }),
            entryStart,
            key: keyInfo.key,
            kind: "non-boolean",
            valueEnd: scanned.valueEnd,
            valueStart,
          };
    return { nextIndex: scanned.nextIndex, property };
  }
  if (source[afterKey] === "," || afterKey >= closeBrace) {
    const commaIndex = source[afterKey] === "," ? afterKey : undefined;
    return {
      nextIndex: commaIndex === undefined ? closeBrace : commaIndex + 1,
      property: {
        ...(commaIndex === undefined ? {} : { commaIndex }),
        entryStart,
        key: keyInfo.key,
        kind: "non-boolean",
        valueEnd: keyInfo.end,
        valueStart: entryStart,
      },
    };
  }
  return {
    nextIndex: scanUntilEntryEnd(source, afterKey, closeBrace).nextIndex,
  };
}

function scanPropertyKey(
  source: string,
  start: number
): { readonly end: number; readonly key: string } | undefined {
  const ch = source[start];
  if (ch === "'" || ch === '"') {
    const end = scanString(source, start);
    return { end, key: source.slice(start + 1, end - 1) };
  }
  const ident = scanIdentifier(source, start);
  if (ident !== undefined) {
    return { end: ident.end, key: ident.value };
  }
  return undefined;
}

function scanUntilEntryEnd(
  source: string,
  start: number,
  closeBrace: number
): {
  readonly commaIndex?: number;
  readonly nextIndex: number;
  readonly valueEnd: number;
} {
  let i = start;
  let lastTokenEnd = start;
  while (i < closeBrace) {
    const afterTrivia = skipTrivia(source, i);
    if (afterTrivia > i) {
      i = afterTrivia;
      continue;
    }
    const ch = source[i];
    if (ch === ",") {
      return { commaIndex: i, nextIndex: i + 1, valueEnd: lastTokenEnd };
    }
    if (ch === "'" || ch === '"') {
      i = scanString(source, i);
      lastTokenEnd = i;
      continue;
    }
    if (ch === "`") {
      i = scanTemplate(source, i);
      lastTokenEnd = i;
      continue;
    }
    const balanced = trySkipBalanced(source, i);
    if (balanced !== undefined) {
      i = balanced === -1 ? closeBrace : balanced;
      lastTokenEnd = Math.min(i, closeBrace);
      continue;
    }
    i += 1;
    lastTokenEnd = i;
  }
  return { nextIndex: closeBrace, valueEnd: lastTokenEnd };
}

function applySingleKeyPatch(
  source: string,
  key: ManagedKey,
  nextValue: BooleanSettingPatch
): string {
  const parsed = parseConfigSource(source);
  if (!parsed.editable) {
    throw new Error(parsed.reason);
  }
  const existing = parsed.properties.find((prop) => prop.key === key);
  if (nextValue === "inherit") {
    return existing === undefined
      ? source
      : removeProperty(source, parsed.span, existing);
  }
  if (existing !== undefined) {
    return `${source.slice(0, existing.valueStart)}${String(nextValue)}${source.slice(existing.valueEnd)}`;
  }
  return insertProperty(source, parsed.span, parsed.properties, key, nextValue);
}

function removeProperty(
  source: string,
  span: ObjectSpan,
  property: ParsedProperty
): string {
  const entryEnd =
    property.commaIndex === undefined
      ? property.valueEnd
      : property.commaIndex + 1;
  const lineStart = source.lastIndexOf("\n", property.entryStart - 1) + 1;
  const nextNewline = source.indexOf("\n", entryEnd);
  const isStandaloneLine =
    lineStart > span.openBrace &&
    nextNewline !== -1 &&
    nextNewline < span.closeBrace &&
    HORIZONTAL_WHITESPACE.test(source.slice(lineStart, property.entryStart)) &&
    TRAILING_LINE_TRIVIA.test(source.slice(entryEnd, nextNewline));

  let updated: string;
  if (isStandaloneLine) {
    updated = `${source.slice(0, lineStart)}${source.slice(nextNewline + 1)}`;
  } else {
    updated = removeInlineProperty(source, span, property, entryEnd);
  }
  return collapseWhitespaceOnlyObject(updated);
}

function removeInlineProperty(
  source: string,
  span: ObjectSpan,
  property: ParsedProperty,
  entryEnd: number
): string {
  if (property.commaIndex !== undefined) {
    let afterComma = entryEnd;
    while (source[afterComma] === " " || source[afterComma] === "\t") {
      afterComma += 1;
    }
    return `${source.slice(0, property.entryStart)}${source.slice(afterComma)}`;
  }
  let before = property.entryStart - 1;
  while (
    before > span.openBrace &&
    (source[before] === " " || source[before] === "\t")
  ) {
    before -= 1;
  }
  if (source[before] === ",") {
    return `${source.slice(0, before)}${source.slice(property.valueEnd)}`;
  }
  return `${source.slice(0, property.entryStart)}${source.slice(property.valueEnd)}`;
}

function collapseWhitespaceOnlyObject(source: string): string {
  const located = findDefaultExportObject(source);
  if (located.kind !== "ok") {
    return source;
  }
  const { openBrace, closeBrace } = located.span;
  const inner = source.slice(openBrace + 1, closeBrace);
  if (inner.length > 0 && inner.trim().length === 0) {
    return `${source.slice(0, openBrace + 1)}${source.slice(closeBrace)}`;
  }
  return source;
}

function insertProperty(
  source: string,
  span: ObjectSpan,
  properties: readonly ParsedProperty[],
  key: ManagedKey,
  value: boolean
): string {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const inner = source.slice(span.openBrace + 1, span.closeBrace);
  const openLineStart = source.lastIndexOf("\n", span.openBrace) + 1;
  const baseIndent =
    LINE_INDENT.exec(source.slice(openLineStart, span.openBrace))?.[0] ?? "";
  const propIndent = detectIndentation(source, baseIndent, properties);

  if (inner.trim().length === 0) {
    const formatted = `${eol}${propIndent}${key}: ${String(value)},${eol}${baseIndent}`;
    return `${source.slice(0, span.openBrace + 1)}${formatted}${source.slice(span.closeBrace)}`;
  }

  const isMultiline = inner.includes("\n");
  const lastProp = properties.at(-1);
  if (!isMultiline && lastProp !== undefined) {
    if (lastProp.commaIndex !== undefined) {
      const insertAt = lastProp.commaIndex + 1;
      return `${source.slice(0, insertAt)} ${key}: ${String(value)},${source.slice(insertAt)}`;
    }
    return `${source.slice(0, lastProp.valueEnd)}, ${key}: ${String(value)}${source.slice(lastProp.valueEnd)}`;
  }

  let working = source;
  let { closeBrace } = span;
  if (lastProp !== undefined && lastProp.commaIndex === undefined) {
    working = `${working.slice(0, lastProp.valueEnd)},${working.slice(lastProp.valueEnd)}`;
    closeBrace += 1;
  }

  const closeLineStart = working.lastIndexOf("\n", closeBrace - 1) + 1;
  const closeLinePrefix = working.slice(closeLineStart, closeBrace);
  if (
    closeLineStart > span.openBrace &&
    HORIZONTAL_WHITESPACE.test(closeLinePrefix)
  ) {
    return `${working.slice(0, closeLineStart)}${propIndent}${key}: ${String(value)},${eol}${working.slice(closeLineStart)}`;
  }
  return `${working.slice(0, closeBrace)}${eol}${propIndent}${key}: ${String(value)},${eol}${baseIndent}${working.slice(closeBrace)}`;
}

function detectIndentation(
  source: string,
  baseIndent: string,
  properties: readonly ParsedProperty[]
): string {
  for (const prop of properties) {
    const lineStart = source.lastIndexOf("\n", prop.entryStart - 1) + 1;
    const prefix = source.slice(lineStart, prop.entryStart);
    if (prefix.length > 0 && HORIZONTAL_WHITESPACE.test(prefix)) {
      return prefix;
    }
  }
  return `${baseIndent}  `;
}

function skipTrivia(source: string, index: number): number {
  let i = index;
  while (i < source.length) {
    const ch = source[i];
    if (ch !== undefined && WHITESPACE.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i = skipLineComment(source, i);
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i = skipBlockComment(source, i);
      continue;
    }
    break;
  }
  return i;
}

function skipLineComment(source: string, start: number): number {
  const newline = source.indexOf("\n", start + 2);
  return newline === -1 ? source.length : newline + 1;
}

function skipBlockComment(source: string, start: number): number {
  const end = source.indexOf("*/", start + 2);
  return end === -1 ? source.length : end + 2;
}

function scanString(source: string, start: number): number {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return source.length;
}

function scanTemplate(source: string, start: number): number {
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      return i + 1;
    }
    if (ch === "$" && source[i + 1] === "{") {
      const close = scanBalanced(source, i + 1, "{", "}");
      i = close === -1 ? source.length : close + 1;
      continue;
    }
    i += 1;
  }
  return source.length;
}

function trySkipBalanced(source: string, index: number): number | undefined {
  const ch = source[index];
  if (ch === "{") {
    const close = scanBalanced(source, index, "{", "}");
    return close === -1 ? -1 : close + 1;
  }
  if (ch === "(") {
    const close = scanBalanced(source, index, "(", ")");
    return close === -1 ? -1 : close + 1;
  }
  if (ch === "[") {
    const close = scanBalanced(source, index, "[", "]");
    return close === -1 ? -1 : close + 1;
  }
  return undefined;
}

function scanBalanced(
  source: string,
  start: number,
  open: string,
  close: string
): number {
  let depth = 0;
  let i = start;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"') {
      i = scanString(source, i);
      continue;
    }
    if (ch === "`") {
      i = scanTemplate(source, i);
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i = skipLineComment(source, i);
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i = skipBlockComment(source, i);
      continue;
    }
    if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function scanIdentifier(
  source: string,
  start: number
): { readonly end: number; readonly value: string } | undefined {
  const first = source[start];
  if (first === undefined || !IDENTIFIER_START.test(first)) {
    return undefined;
  }
  let end = start + 1;
  while (end < source.length) {
    const ch = source[end];
    if (ch === undefined || !IDENTIFIER_PART.test(ch)) {
      break;
    }
    end += 1;
  }
  return { end, value: source.slice(start, end) };
}
