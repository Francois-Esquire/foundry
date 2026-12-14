import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import { readMigrationFiles } from "drizzle-orm/migrator";

const ROOT = import.meta.dirname;
const MIGRATIONS = join(ROOT, "src/database/migrations");
const SCHEMA = "./src/database/schema.ts";
const JOURNAL = join("meta", "_journal.json");
const BUNDLED = "bundled.ts";
const UNRELEASED = "unreleased";
const LEADING_V = /^v/i;
const NON_ALNUM = /[^A-Za-z0-9]+/g;
const EDGE_UNDERSCORES = /^_+|_+$/g;

interface JournalEntry {
  breakpoints: boolean;
  idx: number;
  tag: string;
  version: string;
  when: number;
}

interface Journal {
  entries: JournalEntry[];
}

export interface GenerateMigrationsOptions {
  readonly migrationsDir?: string;
  readonly schema?: string;
}

export interface GenerateReleaseMigrationOptions {
  readonly migrationsDir?: string;
  readonly schema?: string;
  readonly version: string;
  readonly write?: boolean;
}

export function generateMigrations(
  options: GenerateMigrationsOptions = {}
): void {
  const migrationsDir = options.migrationsDir ?? MIGRATIONS;
  const schema = options.schema ?? SCHEMA;
  const staged = stageMigration(migrationsDir, schema, UNRELEASED);
  try {
    const next = bundled(staged.dir, staged.journal);
    const target = join(migrationsDir, BUNDLED);
    if (existsSync(target) && readFileSync(target, "utf8") === next) {
      return;
    }
    mkdirSync(migrationsDir, { recursive: true });
    writeFileSync(target, next);
  } finally {
    rmSync(staged.dir, { force: true, recursive: true });
  }
}

export function checkMigrations(options: GenerateMigrationsOptions = {}): void {
  const migrationsDir = options.migrationsDir ?? MIGRATIONS;
  const schema = options.schema ?? SCHEMA;
  const staged = stageMigration(migrationsDir, schema, UNRELEASED);
  try {
    if (staged.journal.entries.length !== staged.previousCount) {
      throw new Error(
        "Marbles schema has unreleased changes not covered by committed src/database/migrations; run `bun run db:release -- <version>` before releasing."
      );
    }
  } finally {
    rmSync(staged.dir, { force: true, recursive: true });
  }
}

export function materializeShippedMigrations(
  destDir: string,
  options: GenerateMigrationsOptions = {}
): void {
  const migrationsDir = options.migrationsDir ?? MIGRATIONS;
  const schema = options.schema ?? SCHEMA;
  const staged = stageMigration(migrationsDir, schema, UNRELEASED);
  try {
    cpSync(staged.dir, destDir, { recursive: true });
  } finally {
    rmSync(staged.dir, { force: true, recursive: true });
  }
}

export function generateReleaseMigration(
  options: GenerateReleaseMigrationOptions
): Record<string, string> {
  const migrationsDir = options.migrationsDir ?? MIGRATIONS;
  const schema = options.schema ?? SCHEMA;
  const name = releaseMigrationName(options.version);
  const staged = stageMigration(migrationsDir, schema, name);
  try {
    if (staged.journal.entries.length === staged.previousCount) {
      return {};
    }
    const files: Record<string, string> = {
      ...collectChangedFiles(staged.dir, migrationsDir, "", ".sql"),
      ...collectChangedFiles(
        staged.dir,
        migrationsDir,
        "meta",
        "_snapshot.json"
      ),
      [JOURNAL]: readFileSync(join(staged.dir, JOURNAL), "utf8"),
    };

    if (options.write) {
      for (const [rel, content] of Object.entries(files)) {
        const dest = join(migrationsDir, rel);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, content);
      }
      const nextBundled = bundled(migrationsDir, staged.journal);
      writeFileSync(join(migrationsDir, BUNDLED), nextBundled);
    }

    return files;
  } finally {
    rmSync(staged.dir, { force: true, recursive: true });
  }
}

function collectChangedFiles(
  stagedDir: string,
  migrationsDir: string,
  subdir: string,
  suffix: string
): Record<string, string> {
  const sourceDir = subdir ? join(stagedDir, subdir) : stagedDir;
  if (!existsSync(sourceDir)) {
    return {};
  }
  const files: Record<string, string> = {};
  for (const entry of readdirSync(sourceDir)) {
    if (!entry.endsWith(suffix)) {
      continue;
    }
    const rel = subdir ? join(subdir, entry) : entry;
    const nextContent = readFileSync(join(stagedDir, rel), "utf8");
    const currentPath = join(migrationsDir, rel);
    if (
      !existsSync(currentPath) ||
      readFileSync(currentPath, "utf8") !== nextContent
    ) {
      files[rel] = nextContent;
    }
  }
  return files;
}

function releaseMigrationName(version: string): string {
  const normalized = version
    .replace(LEADING_V, "")
    .replaceAll(NON_ALNUM, "_")
    .replace(EDGE_UNDERSCORES, "");
  if (normalized.length === 0) {
    throw new Error(`Invalid release version for migration name: "${version}"`);
  }
  return `v${normalized}`;
}

function stageMigration(
  migrationsDir: string,
  schema: string,
  name: string
): {
  readonly dir: string;
  readonly journal: Journal;
  readonly previousCount: number;
} {
  const staged = mkdtempSync(join(tmpdir(), "marbles-migrations-"));
  try {
    if (existsSync(migrationsDir)) {
      cpSync(migrationsDir, staged, {
        filter: (src) => !src.endsWith(BUNDLED),
        recursive: true,
      });
    }
    const journalPath = join(staged, JOURNAL);
    const previousCount = existsSync(journalPath)
      ? (JSON.parse(readFileSync(journalPath, "utf8")) as Journal).entries
          .length
      : 0;
    const generated = spawnSync(
      resolve(ROOT, "../../node_modules/.bin/drizzle-kit"),
      [
        "generate",
        "--dialect",
        "sqlite",
        "--schema",
        schema,
        "--out",
        relative(ROOT, staged),
        "--name",
        name,
      ],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, NODE_OPTIONS: "--conditions=import" },
      }
    );
    if (generated.status !== 0) {
      throw new Error(
        `drizzle-kit could not generate the Marbles migrations: ${generated.stdout}${generated.stderr}`
      );
    }
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    if (
      journal.entries.length === previousCount &&
      !generated.stdout.includes("No schema changes")
    ) {
      throw new Error(
        `drizzle-kit exited without creating a migration or reporting "No schema changes": ${generated.stdout}${generated.stderr}`
      );
    }
    let adjusted = false;
    for (
      let index = previousCount;
      index < journal.entries.length;
      index += 1
    ) {
      const current = journal.entries[index];
      if (current === undefined) {
        continue;
      }
      const expectedWhen =
        index === 0 ? 0 : (journal.entries[index - 1]?.when ?? 0) + 1;
      if (current.when !== expectedWhen) {
        current.when = expectedWhen;
        adjusted = true;
      }
    }
    if (adjusted) {
      writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    }
    return { dir: staged, journal, previousCount };
  } catch (error) {
    rmSync(staged, { force: true, recursive: true });
    throw error;
  }
}

function bundled(staged: string, journal: Journal): string {
  const migrations = readMigrationFiles({ migrationsFolder: staged }).map(
    (migration, index) =>
      [
        "  {",
        `    hash: ${JSON.stringify(migration.hash)},`,
        "    sql: [",
        ...migration.sql.map(
          (statement) => `      ${JSON.stringify(statement)},`
        ),
        "    ],",
        `    tag: ${JSON.stringify(journal.entries[index]?.tag ?? String(index))},`,
        `    when: ${String(migration.folderMillis)},`,
        "  },",
      ].join("\n")
  );
  return `export const BUNDLED_MIGRATIONS = [\n${migrations.join("\n")}\n] as const;\n`;
}

function parseCliArgs(argv: readonly string[]): {
  readonly check: boolean;
  readonly json: boolean;
  readonly migrationsDir?: string;
  readonly release?: string;
  readonly schema?: string;
  readonly write: boolean;
} {
  let check = false;
  let json = false;
  let migrationsDir: string | undefined;
  let release: string | undefined;
  let schema: string | undefined;
  let write = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--write") {
      write = true;
    } else if (arg === "--release") {
      release = argv[index + 1];
      index += 1;
    } else if (arg?.startsWith("--release=")) {
      release = arg.slice("--release=".length);
    } else if (arg === "--migrations-dir") {
      migrationsDir = argv[index + 1];
      index += 1;
    } else if (arg?.startsWith("--migrations-dir=")) {
      migrationsDir = arg.slice("--migrations-dir=".length);
    } else if (arg === "--schema") {
      schema = argv[index + 1];
      index += 1;
    } else if (arg?.startsWith("--schema=")) {
      schema = arg.slice("--schema=".length);
    }
  }
  return { check, json, migrationsDir, release, schema, write };
}

if (import.meta.main) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.check) {
    checkMigrations({
      migrationsDir: cli.migrationsDir,
      schema: cli.schema,
    });
  } else if (cli.release === undefined) {
    generateMigrations({
      migrationsDir: cli.migrationsDir,
      schema: cli.schema,
    });
  } else {
    const files = generateReleaseMigration({
      migrationsDir: cli.migrationsDir,
      schema: cli.schema,
      version: cli.release,
      write: cli.write,
    });
    if (cli.json) {
      process.stdout.write(`${JSON.stringify(files)}\n`);
    }
  }
}
