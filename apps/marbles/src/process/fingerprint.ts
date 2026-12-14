import { createHash } from "node:crypto";
import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import ignore, { type Ignore } from "ignore";

import type { WorkspaceRecord } from "~/state/workspace";
import { DATA_EXTENSIONS, isModulePath } from "~/workspace/source";

const SKIPPED = new Set([
  ".cache",
  ".git",
  ".next",
  ".turbo",
  "build",
  "coverage",
  "dist",
  "node_modules",
]);

const TREE_LIMIT = 20_000;

const CHANGED = "changed since it was read";

interface IgnoreScope {
  readonly base: string;
  readonly matcher: Ignore;
}

function toPosix(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}

function readGitignore(dir: string): Ignore | undefined {
  try {
    const content = readFileSync(join(dir, ".gitignore"), "utf8");
    return ignore().add(content);
  } catch {
    return undefined;
  }
}

function scopedPath(base: string, relPosix: string): string | null {
  if (base === "") {
    return relPosix;
  }
  const prefix = `${base}/`;
  return relPosix.startsWith(prefix) ? relPosix.slice(prefix.length) : null;
}

function isGitignored(
  scopes: readonly IgnoreScope[],
  relPosix: string,
  isDirectory: boolean
): boolean {
  let verdict = false;
  for (const scope of scopes) {
    const scoped = scopedPath(scope.base, relPosix);
    if (scoped === null || scoped === "") {
      continue;
    }
    const result = scope.matcher.test(isDirectory ? `${scoped}/` : scoped);
    if (result.ignored) {
      verdict = true;
    } else if (result.unignored) {
      verdict = false;
    }
  }
  return verdict;
}

function isProtectedTarget(
  candidate: string,
  protectedTarget: string | undefined
): boolean {
  if (protectedTarget === undefined) {
    return false;
  }
  if (candidate === protectedTarget) {
    return true;
  }
  const toCandidate = relative(protectedTarget, candidate);
  if (
    toCandidate !== "" &&
    !toCandidate.startsWith("..") &&
    !toCandidate.startsWith(sep)
  ) {
    return true;
  }
  const toProtected = relative(candidate, protectedTarget);
  return (
    toProtected !== "" &&
    !toProtected.startsWith("..") &&
    !toProtected.startsWith(sep)
  );
}

export class FileDigests {
  readonly #known = new Map<
    string,
    { readonly hash: string; readonly mtimeMs: number; readonly size: number }
  >();

  of(file: string): string | undefined {
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(file);
    } catch {
      this.#known.delete(file);
      return;
    }
    const known = this.#known.get(file);
    if (
      known !== undefined &&
      known.size === stat.size &&
      known.mtimeMs === stat.mtimeMs
    ) {
      return known.hash;
    }
    let hash: string;
    try {
      hash = createHash("sha256").update(readFileSync(file)).digest("hex");
    } catch {
      return;
    }
    this.#known.set(file, { hash, mtimeMs: stat.mtimeMs, size: stat.size });
    return hash;
  }

  modified(file: string): number | undefined {
    return statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  }
}

export interface WorkspacePrint {
  readonly files: ReadonlyMap<string, string>;
  readonly outside: ReadonlyMap<string, string>;
  readonly root: string;
  readonly tree: string;
}

export interface Fingerprint {
  readonly digest: string;
  readonly installation: string;
  readonly sources: ReadonlyMap<string, WorkspacePrint>;
}

type Registration = Pick<WorkspaceRecord, "config" | "id" | "root">;

function isUnder(root: string, file: string): boolean {
  const path = relative(root, file);
  return path !== "" && !path.startsWith("..") && !path.startsWith(sep);
}

function importable(file: string): boolean {
  return (
    isModulePath(file) ||
    DATA_EXTENSIONS.has(extname(file)) ||
    basename(file).startsWith(".env")
  );
}

function entriesOf(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function shouldSkipEntry(
  entry: Dirent,
  path: string,
  relPosix: string,
  scopes: readonly IgnoreScope[],
  ignored: ReadonlySet<string>,
  protectedTarget: string | undefined
): boolean {
  if (SKIPPED.has(entry.name) || ignored.has(path)) {
    return true;
  }
  if (isProtectedTarget(path, protectedTarget)) {
    return false;
  }
  return isGitignored(scopes, toPosix(relPosix), entry.isDirectory());
}

function nextGitignoreScopes(
  path: string,
  relPosix: string,
  scopes: readonly IgnoreScope[]
): readonly IgnoreScope[] {
  const nestedMatcher = readGitignore(path);
  return nestedMatcher === undefined
    ? scopes
    : [...scopes, { base: relPosix, matcher: nestedMatcher }];
}

function filesBelow(
  dir: string,
  limit: number,
  ignored: ReadonlySet<string>,
  protectedTarget?: string
): string[] | undefined {
  const files: string[] = [];
  const rootMatcher = readGitignore(dir);
  const initialScopes: readonly IgnoreScope[] =
    rootMatcher === undefined ? [] : [{ base: "", matcher: rootMatcher }];
  const pending: {
    readonly dir: string;
    readonly relBase: string;
    readonly scopes: readonly IgnoreScope[];
  }[] = [{ dir, relBase: "", scopes: initialScopes }];

  for (
    let current = pending.pop();
    current !== undefined;
    current = pending.pop()
  ) {
    for (const entry of entriesOf(current.dir)) {
      const path = join(current.dir, entry.name);
      const relPosix =
        current.relBase === ""
          ? entry.name
          : `${current.relBase}/${entry.name}`;
      if (
        shouldSkipEntry(
          entry,
          path,
          relPosix,
          current.scopes,
          ignored,
          protectedTarget
        )
      ) {
        continue;
      }
      if (entry.isDirectory()) {
        pending.push({
          dir: path,
          relBase: relPosix,
          scopes: nextGitignoreScopes(path, relPosix, current.scopes),
        });
      } else if (entry.isFile() && importable(path)) {
        files.push(path);
      }
    }
    if (files.length > limit) {
      return;
    }
  }
  return files.sort();
}

export function treeDigest(
  registration: Registration,
  digests: FileDigests,
  ignored: ReadonlySet<string> = new Set()
): string {
  return digestOfTree(treeFiles(registration, digests, ignored).files);
}

function treeFiles(
  registration: Registration,
  digests: FileDigests,
  ignored: ReadonlySet<string>
): { readonly files: ReadonlyMap<string, string>; readonly root: string } {
  const protectedTarget =
    registration.config ?? join(registration.root, ".foundry", "marbles");
  let { root } = registration;
  let files = filesBelow(root, TREE_LIMIT, ignored, protectedTarget);
  if (files === undefined && registration.config !== null) {
    root = dirname(registration.config);
    files = filesBelow(root, TREE_LIMIT, ignored, protectedTarget);
  }
  const entries = new Map<string, string>();
  for (const file of files ?? []) {
    entries.set(relative(root, file), digests.of(file) ?? "missing");
  }
  return { files: entries, root };
}

function digestOfTree(files: ReadonlyMap<string, string>): string {
  const hash = createHash("sha256");
  for (const [path, digest] of [...files].sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    hash.update(`\0${path}\0${digest}`);
  }
  return hash.digest("hex");
}

export function withRead(
  print: WorkspacePrint,
  file: string,
  readAt: number,
  digests: FileDigests
): WorkspacePrint {
  const covered =
    isUnder(print.root, file) && print.files.has(relative(print.root, file));
  if (covered || print.outside.has(file)) {
    return print;
  }
  const modified = digests.modified(file);
  const unchanged = modified !== undefined && modified < readAt;
  const outside = new Map(print.outside);
  outside.set(file, (unchanged && digests.of(file)) || CHANGED);
  return { ...print, outside };
}

export function printNow(
  registration: Registration,
  outside: Iterable<string>,
  digests: FileDigests,
  ignored: ReadonlySet<string> = new Set()
): WorkspacePrint {
  const tree = treeFiles(registration, digests, ignored);
  const read = new Map<string, string>();
  for (const file of outside) {
    read.set(file, digests.of(file) ?? "missing");
  }
  return {
    files: tree.files,
    outside: read,
    root: tree.root,
    tree: digestOfTree(tree.files),
  };
}

export function fingerprintOf(
  installation: string,
  sources: ReadonlyMap<string, WorkspacePrint>
): Fingerprint {
  const hash = createHash("sha256");
  hash.update(installation);
  for (const [id, print] of [...sources].sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    hash.update(`\0${id}\0${print.tree}`);
    for (const [file, digest] of [...print.outside].sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      hash.update(`\0${file}\0${digest}`);
    }
  }
  return { digest: hash.digest("hex"), installation, sources };
}

export function watching(
  candidate: Fingerprint,
  watched: Fingerprint | undefined
): Fingerprint {
  if (watched === undefined) {
    return candidate;
  }
  const sources = new Map<string, WorkspacePrint>();
  for (const [id, print] of candidate.sources) {
    const kept = watched.sources.get(id)?.outside ?? new Map<string, string>();
    sources.set(id, {
      ...print,
      outside: new Map([...kept, ...print.outside]),
    });
  }
  return fingerprintOf(candidate.installation, sources);
}

const shared = new FileDigests();

export function sourceDigests(
  records: readonly Registration[],
  files: ReadonlyMap<string, readonly string[]>
): ReadonlyMap<string, string> {
  const digests = new Map<string, string>();
  for (const record of records) {
    const tree = printNow(record, [], shared);
    const outside = (files.get(record.id) ?? []).filter(
      (file) =>
        !(isUnder(tree.root, file) && tree.files.has(relative(tree.root, file)))
    );
    const print = printNow(record, outside, shared);
    digests.set(
      record.id,
      fingerprintOf("", new Map([[record.id, print]])).digest
    );
  }
  return digests;
}

export function installationDigest(entry: string, version: string): string {
  const root = entry.endsWith(".ts") ? dirname(dirname(entry)) : dirname(entry);
  const hash = createHash("sha256");
  hash.update(version);
  for (const file of installationFiles(root)) {
    let stamp: string;
    try {
      const stat = statSync(file);
      stamp = `${String(stat.size)}:${String(stat.mtimeMs)}`;
    } catch {
      stamp = "missing";
    }
    hash.update(`\0${file}\0${stamp}`);
  }
  return hash.digest("hex");
}

function installationFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") {
        continue;
      }
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(path);
      } else if (entry.isFile()) {
        files.push(path);
      }
    }
  };
  visit(root);
  return files.sort();
}
