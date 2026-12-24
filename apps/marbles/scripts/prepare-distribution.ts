import { version } from "../package.json";
import { readPublicExports } from "./knowledge/exports";
import { PACKAGE_ROOT } from "./knowledge/manifest";
import { type RenderTarget, renderSkill } from "./knowledge/render";
import {
  apiProblems,
  includeProblems,
  linkProblems,
  skillDrift,
} from "./knowledge/validate";
import { writeBundle, writeSkill } from "./knowledge/write";

const MODES = new Set(["--bundle", "--check", "--sync"]);
const mode = process.argv[2] ?? "--bundle";
if (!MODES.has(mode)) {
  throw new Error(`Expected one of ${[...MODES].join(", ")}, got ${mode}`);
}

const exports = readPublicExports(PACKAGE_ROOT);
const target: RenderTarget =
  mode === "--bundle" ? { kind: "bundle", version } : { kind: "repo" };
const files = renderSkill(exports, target);
const problems = [
  ...apiProblems(files, exports),
  ...includeProblems(files),
  ...linkProblems(files),
  ...(mode === "--check" ? skillDrift(files) : []),
];

if (problems.length > 0) {
  process.stderr.write(
    `${problems.join("\n")}\nUpdate the documentation or scripts/knowledge/manifest.ts, then run \`bun run --cwd apps/marbles knowledge:sync\`.\n`
  );
  process.exit(1);
}

if (mode === "--sync") {
  writeSkill(files);
} else if (mode === "--bundle") {
  writeBundle(PACKAGE_ROOT, files, version);
}
