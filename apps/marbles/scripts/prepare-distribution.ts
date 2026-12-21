import { version } from "../package.json";
import {
  apiProblems,
  PACKAGE_ROOT,
  readPublicExports,
  renderSkill,
  skillDrift,
  writeBundle,
  writeSkill,
} from "./knowledge";

const MODES = new Set(["--bundle", "--check", "--sync"]);
const mode = process.argv[2] ?? "--bundle";
if (!MODES.has(mode)) {
  throw new Error(`Expected one of ${[...MODES].join(", ")}, got ${mode}`);
}

const exports = readPublicExports(PACKAGE_ROOT);
const files = renderSkill(exports);
const problems = [
  ...apiProblems(files, exports),
  ...(mode === "--check" ? skillDrift(files) : []),
];

if (problems.length > 0) {
  process.stderr.write(
    `${problems.join("\n")}\nUpdate the documentation, then run \`bun run --cwd apps/marbles knowledge:sync\`.\n`
  );
  process.exit(1);
}

if (mode === "--sync") {
  writeSkill(files);
} else if (mode === "--bundle") {
  writeBundle(PACKAGE_ROOT, files, version);
}
