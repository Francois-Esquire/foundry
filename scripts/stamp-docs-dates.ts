import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DOCS_ROOT = join(REPO_ROOT, "apps/documentation");
const CONTENT_DIRS = ["marbles", "prompts", "research"] as const;
const DOC_FILE_PATTERN =
  /^apps\/documentation\/(?:marbles|prompts|research)\/.+\.mdx?$/;
const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/;
const DATE_FIELD_PATTERN = /^date:\s*(.+)$/m;
const LAST_MODIFIED_FIELD_PATTERN = /^lastModified:\s*(.+)$/m;
const ISO_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}/;
const NEWLINE_PATTERN = /\r?\n/;

function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function collectDocFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) {
      return;
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.name.endsWith(".md") || entry.name.endsWith(".mdx")) {
        files.push(relative(REPO_ROOT, fullPath).replaceAll("\\", "/"));
      }
    }
  };
  for (const dir of CONTENT_DIRS) {
    walk(join(DOCS_ROOT, dir));
  }
  return files.sort();
}

function stagedDocFiles(): string[] {
  const output = execFileSync(
    "git",
    ["diff", "--cached", "--name-only", "--diff-filter=ACM", "-z"],
    { cwd: REPO_ROOT, encoding: "utf8" }
  );
  return output
    .split("\0")
    .filter((file) => DOC_FILE_PATTERN.test(file))
    .sort();
}

interface GitHistoryDates {
  readonly modified: Map<string, string>;
  readonly published: Map<string, string>;
}

function readGitHistoryDates(): GitHistoryDates {
  const output = execFileSync(
    "git",
    [
      "log",
      "--format=%x00%cs",
      "--name-status",
      "-M100%",
      "--",
      "apps/documentation/marbles",
      "apps/documentation/prompts",
      "apps/documentation/research",
    ],
    { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
  );

  const modified = new Map<string, string>();
  const published = new Map<string, string>();
  const currentNames = new Map<string, string>();
  const added = new Set<string>();
  let currentDate = "";

  for (const line of output.split("\n")) {
    if (line.startsWith("\0")) {
      currentDate = line.slice(1).trim();
      continue;
    }
    if (!(currentDate && line)) {
      continue;
    }
    const [status = "", from = "", to] = line.split("\t");
    const path = to ?? from;
    if (!path) {
      continue;
    }
    const name = currentNames.get(path) ?? path;
    if (!modified.has(name)) {
      modified.set(name, currentDate);
    }
    if (!added.has(name)) {
      published.set(name, currentDate);
      if (status === "A") {
        added.add(name);
      }
    }
    if (status.startsWith("R")) {
      currentNames.set(from, name);
    }
  }

  return { modified, published };
}

function updateFrontmatterDates(
  source: string,
  options: { readonly date?: string; readonly lastModified: string }
): string {
  const match = FRONTMATTER_PATTERN.exec(source);
  if (!match) {
    return source;
  }
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const body = match[1] ?? "";
  const lines = body.split(NEWLINE_PATTERN);

  const hasDate = DATE_FIELD_PATTERN.test(body);
  const hasLastModified = LAST_MODIFIED_FIELD_PATTERN.test(body);

  let updated = lines;
  if (hasLastModified) {
    updated = updated.map((line) =>
      LAST_MODIFIED_FIELD_PATTERN.test(line)
        ? `lastModified: ${options.lastModified}`
        : line
    );
  }
  if (!hasDate && options.date) {
    updated = [...updated, `date: ${options.date}`];
  }
  if (!hasLastModified) {
    updated = [...updated, `lastModified: ${options.lastModified}`];
  }

  const nextFrontmatter = `---${newline}${updated.join(newline)}${newline}---${match[2] ?? ""}`;
  return `${nextFrontmatter}${source.slice(match[0].length)}`;
}

function hasValidDate(source: string): boolean {
  const match = FRONTMATTER_PATTERN.exec(source);
  if (!match) {
    return false;
  }
  const field = DATE_FIELD_PATTERN.exec(match[1] ?? "");
  return field !== null && ISO_DAY_PATTERN.test(field[1]?.trim() ?? "");
}

function unstagedDocFiles(): Set<string> {
  const output = execFileSync("git", ["diff", "--name-only", "-z"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return new Set(
    output.split("\0").filter((file) => DOC_FILE_PATTERN.test(file))
  );
}

function readStagedContent(relPath: string): string {
  return execFileSync("git", ["show", `:${relPath}`], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

function writeStagedBlob(relPath: string, content: string): void {
  const hash = execFileSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    input: content,
  }).trim();
  execFileSync(
    "git",
    ["update-index", "--cacheinfo", `100644,${hash},${relPath}`],
    { cwd: REPO_ROOT }
  );
}

function stampStagedFiles(files: readonly string[], date: string): string[] {
  const partiallyStaged = unstagedDocFiles();
  const changed: string[] = [];

  for (const relPath of files) {
    const staged = readStagedContent(relPath);
    const nextStaged = updateFrontmatterDates(staged, {
      date: hasValidDate(staged) ? undefined : date,
      lastModified: date,
    });
    if (nextStaged === staged) {
      continue;
    }

    writeStagedBlob(relPath, nextStaged);

    const absPath = join(REPO_ROOT, relPath);
    if (existsSync(absPath)) {
      if (partiallyStaged.has(relPath)) {
        const working = readFileSync(absPath, "utf8");
        const nextWorking = updateFrontmatterDates(working, {
          date: hasValidDate(working) ? undefined : date,
          lastModified: date,
        });
        if (nextWorking !== working) {
          writeFileSync(absPath, nextWorking, "utf8");
        }
      } else {
        writeFileSync(absPath, nextStaged, "utf8");
      }
    }

    changed.push(relPath);
  }

  return changed;
}

function stampFiles(
  files: readonly string[],
  resolveDates: (file: string) => { date?: string; lastModified: string }
): string[] {
  const changed: string[] = [];
  for (const relPath of files) {
    const absPath = join(REPO_ROOT, relPath);
    if (!existsSync(absPath)) {
      continue;
    }
    const original = readFileSync(absPath, "utf8");
    const dates = resolveDates(relPath);
    const next = updateFrontmatterDates(original, {
      date: hasValidDate(original) ? undefined : dates.date,
      lastModified: dates.lastModified,
    });
    if (next !== original) {
      writeFileSync(absPath, next, "utf8");
      changed.push(relPath);
    }
  }
  return changed;
}

const args = new Set(process.argv.slice(2));
const today = todayIsoDate();

if (args.has("--seed")) {
  const history = readGitHistoryDates();
  const files = collectDocFiles();
  const changed = stampFiles(files, (file) => ({
    date: history.published.get(file) ?? today,
    lastModified: history.modified.get(file) ?? today,
  }));
  process.stdout.write(
    `Seeded frontmatter dates on ${changed.length}/${files.length} documentation pages.\n`
  );
} else if (args.has("--staged")) {
  const files = stagedDocFiles();
  if (files.length > 0) {
    const changed = stampStagedFiles(files, today);
    if (changed.length > 0) {
      process.stdout.write(
        `Stamped docs frontmatter dates on ${changed.length} staged page(s).\n`
      );
    }
  }
} else {
  const explicit = process.argv
    .slice(2)
    .filter((arg) => !arg.startsWith("-"))
    .map((arg) => relative(REPO_ROOT, resolve(arg)).replaceAll("\\", "/"))
    .filter((file) => DOC_FILE_PATTERN.test(file));
  if (explicit.length === 0) {
    process.stdout.write(
      "Usage: bun run docs:stamp-dates --staged | --seed | <doc-files...>\n"
    );
    process.exit(0);
  }
  const changed = stampFiles(explicit, () => ({
    date: today,
    lastModified: today,
  }));
  process.stdout.write(
    `Stamped docs frontmatter dates on ${changed.length}/${explicit.length} page(s).\n`
  );
}
