export const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

const NAMED_INPUTS = new Set([".gitignore", "bun.lock", "pnpm-workspace.yaml"]);

export const GENERATED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  "storybook-static",
]);

export function isAnalysisInput(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    SOURCE_FILE.test(name) || name.endsWith(".json") || NAMED_INPUTS.has(name)
  );
}
