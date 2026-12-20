import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS, shippedMigrations } from "~/database/migrate";

interface Journal {
  entries: {
    breakpoints?: boolean;
    idx?: number;
    tag: string;
    version?: string;
    when: number;
  }[];
}

function readJournal(folder: string): Journal {
  return JSON.parse(
    readFileSync(join(folder, "meta", "_journal.json"), "utf8")
  ) as Journal;
}

function copyShippedMigrations(dest: string): void {
  const shipped = shippedMigrations();
  const committed = readJournal(MIGRATIONS);
  cpSync(MIGRATIONS, dest, {
    filter: (src) => !src.endsWith("bundled.ts"),
    recursive: true,
  });
  if (shipped.length === committed.entries.length) {
    return;
  }
  const journal = readJournal(dest);
  for (
    let index = committed.entries.length;
    index < shipped.length;
    index += 1
  ) {
    const migration = shipped[index];
    if (migration === undefined) {
      continue;
    }
    journal.entries.push({
      breakpoints: true,
      idx: index,
      tag: migration.tag,
      version: "6",
      when: migration.when,
    });
    writeFileSync(
      join(dest, `${migration.tag}.sql`),
      migration.sql.join("--> statement-breakpoint")
    );
  }
  mkdirSync(join(dest, "meta"), { recursive: true });
  writeFileSync(
    join(dest, "meta", "_journal.json"),
    JSON.stringify(journal, null, 2)
  );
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
