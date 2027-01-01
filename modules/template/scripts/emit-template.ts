import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const DEFAULT_TEMPLATE_DIR = path.join(PACKAGE_ROOT, "template");
const OUTPUT_PATH = path.join(PACKAGE_ROOT, "src/files.generated.ts");

const IGNORED_ENTRIES = new Set([
  ".DS_Store",
  ".data",
  ".tmp",
  ".turbo",
  "bun.lock",
  "dist",
  "generated",
  "node_modules",
]);

function isIgnoredEntry(name: string): boolean {
  return (
    IGNORED_ENTRIES.has(name) ||
    name.includes(".sqlite") ||
    name === ".env" ||
    (name.startsWith(".env.") &&
      name !== ".env.example" &&
      name !== ".env.schema")
  );
}

export async function readTemplateFiles(
  templateDir = DEFAULT_TEMPLATE_DIR
): Promise<Readonly<Record<string, string>>> {
  const entries: [string, string][] = [];

  async function walk(directory: string, prefix: string): Promise<void> {
    const items = await readdir(directory, { withFileTypes: true });
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (isIgnoredEntry(item.name)) {
        continue;
      }
      const relativePath = prefix ? `${prefix}/${item.name}` : item.name;
      const absolutePath = path.join(directory, item.name);
      if (item.isDirectory()) {
        await walk(absolutePath, relativePath);
      } else if (item.isFile()) {
        const content = await readFile(absolutePath, "utf8");
        entries.push([relativePath, content]);
      }
    }
  }

  await walk(templateDir, "");
  entries.sort(([a], [b]) => {
    if (a < b) {
      return -1;
    }
    return a > b ? 1 : 0;
  });
  return Object.freeze(Object.fromEntries(entries));
}

export function renderTemplateFilesModule(
  files: Readonly<Record<string, string>>
): string {
  const lines = [
    "export const MODULE_TEMPLATE_FILES: Readonly<Record<string, string>> = Object.freeze({",
    ...Object.entries(files).map(
      ([filePath, content]) =>
        `  ${JSON.stringify(filePath)}: ${JSON.stringify(content)},`
    ),
    "});",
    "",
  ];
  return lines.join("\n");
}

if (process.argv[1] !== undefined && import.meta.url.startsWith("file:")) {
  const self = fileURLToPath(import.meta.url);
  if (path.resolve(process.argv[1]) === self) {
    const files = await readTemplateFiles();
    await writeFile(OUTPUT_PATH, renderTemplateFilesModule(files), "utf8");
  }
}
