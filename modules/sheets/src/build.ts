import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  defineModuleVersion,
  encodeModulePackage,
  MODULE_MIME,
  moduleIdSchema,
  parseModuleManifest,
} from "@foundry/modules";
import { buildModuleSdkPack } from "@foundry/modules/sdk";
import { build } from "bun";
import { SHEETS_MODULE_ID, SHEETS_PACKAGE_PATH } from ".";

const root = new URL("../", import.meta.url);
const require = createRequire(import.meta.url);

async function bundle(entry: string, target: "browser" | "bun") {
  const built = await build({
    entrypoints: [fileURLToPath(new URL(entry, root))],
    ...(target === "browser"
      ? { define: { "process.env.NODE_ENV": JSON.stringify("production") } }
      : {}),
    format: "esm",
    target,
  });
  if (!built.success) {
    throw new AggregateError(built.logs, `Could not bundle ${entry}`);
  }
  const [output, ...extra] = built.outputs;
  if (output?.kind !== "entry-point" || extra.length > 0) {
    const paths = built.outputs.map(({ path }) => path).join(", ");
    throw new Error(
      `${entry} must bundle to one script, but Bun wrote: ${paths}`
    );
  }
  return output.text();
}

const sdkPack = await buildModuleSdkPack();
const sdkEsm: string | undefined = sdkPack.files["dist/index.js"];
if (sdkEsm === undefined) {
  throw new Error("The Module SDK pack has no dist/index.js");
}
const agenticCssPath = require.resolve("@foundry/agentic-kit/ui/agentic.css");
const files: Record<string, string> = {
  "outputs/agentic.css": await readFile(agenticCssPath, "utf8"),
  "outputs/program.js": await bundle("src/program.ts", "bun"),
  "outputs/sdk.js": sdkEsm,
  "outputs/view.html": await readFile(new URL("src/view.html", root), "utf8"),
  "outputs/view.js": await bundle("src/view.tsx", "browser"),
};
const manifestText = await readFile(
  new URL("foundry.module.json", root),
  "utf8"
);
const manifest = parseModuleManifest(JSON.parse(manifestText));
const bytes = Object.fromEntries(
  Object.entries(files).map(([path, text]) => [
    path,
    new TextEncoder().encode(text),
  ])
);
const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
const artifact = await artifacts.create({
  entries: Object.fromEntries(
    Object.entries(bytes).map(([path, data]) => [path, { bytes: data }])
  ),
  freeze: { tag: "1.0.0" },
  name: "Sheets",
  type: MODULE_MIME,
});
const { content } = artifact;
if (!(content && "tree" in content)) {
  throw new Error("The Sheets release has no Content");
}
const module = {
  artifactId: artifact.id,
  id: moduleIdSchema.parse(SHEETS_MODULE_ID),
};
const version = defineModuleVersion({ artifact, content, manifest, module });
const encoded = await encodeModulePackage({
  artifact,
  content,
  files: bytes,
  module,
  version,
});
await mkdir(new URL("./", SHEETS_PACKAGE_PATH), { recursive: true });
await writeFile(SHEETS_PACKAGE_PATH, encoded);
process.stdout.write(
  `Built ${fileURLToPath(SHEETS_PACKAGE_PATH)} (${String(encoded.length)} characters)\n`
);
