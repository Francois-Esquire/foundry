import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS, shippedMigrations } from "~/database/migrate";
import { materializeShippedMigrations } from "../../drizzle.generate";

interface Journal {
  entries: {
    breakpoints?: boolean;
    idx?: number;
    tag: string;
    version?: string;
    when: number;
  }[];
}

let cachedShippedDir: string | undefined;

function readJournal(folder: string): Journal {
  return JSON.parse(
    readFileSync(join(folder, "meta", "_journal.json"), "utf8")
  ) as Journal;
}

function copyShippedMigrations(dest: string): void {
  const shippedCount = shippedMigrations().length;
  const committedCount = readJournal(MIGRATIONS).entries.length;
  if (shippedCount === committedCount) {
    cpSync(MIGRATIONS, dest, {
      filter: (src) => !src.endsWith("bundled.ts"),
      recursive: true,
    });
    return;
  }
  if (cachedShippedDir === undefined) {
    const dir = mkdtempSync(join(tmpdir(), "marbles-shipped-migrations-"));
    materializeShippedMigrations(dir);
    cachedShippedDir = dir;
    process.once("exit", () => {
      rmSync(dir, { force: true, recursive: true });
    });
  }
  cpSync(cachedShippedDir, dest, { recursive: true });
}

export function withProbeMigrationFolder(
  dir: string,
  options: {
    readonly name?: string;
    readonly sql?: string;
    readonly tag?: string;
  } = {}
): string {
  const folder = join(dir, options.name ?? "migrations-next");
  copyShippedMigrations(folder);
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = readJournal(folder);
  const last = journal.entries.at(-1);
  if (last === undefined) {
    throw new Error("no migrations are committed");
  }
  const tag = options.tag ?? "9999_probe";
  journal.entries.push({
    ...last,
    idx: journal.entries.length,
    tag,
    when: last.when + 1,
  });
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  writeFileSync(
    join(folder, `${tag}.sql`),
    options.sql ??
      "CREATE TABLE `marbles_probe` (`id` text PRIMARY KEY NOT NULL);\n"
  );
  return folder;
}
