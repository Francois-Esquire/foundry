import { mkdir, readFile, writeFile } from "node:fs/promises";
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
import { DOCUMENTS_MODULE_ID, DOCUMENTS_PACKAGE_PATH } from ".";

const root = new URL("../", import.meta.url);

async function bundle(
  entry: string,
  target: "browser" | "bun",
  define?: Record<string, string>
) {
  const built = await build({
    define,
    entrypoints: [new URL(entry, root).pathname],
    format: "esm",
    target,
  });
  const [output] = built.outputs;
  if (!(built.success && output)) {
    throw new AggregateError(built.logs, `Could not bundle ${entry}`);
  }
  return output.text();
}

const sdkPack = await buildModuleSdkPack();
const sdkEsm: string | undefined = sdkPack.files["dist/index.js"];
if (sdkEsm === undefined) {
  throw new Error("The Module SDK pack has no dist/index.js");
}

const agenticCssUrl = new URL(
  import.meta.resolve("@foundry/agentic-kit/ui/agentic.css")
);

const files: Record<string, string> = {
  "outputs/agentic.css": await readFile(agenticCssUrl, "utf8"),
  "outputs/program.js": await bundle("src/program.ts", "bun"),
  "outputs/sdk.js": sdkEsm,
  "outputs/view.html": await readFile(new URL("src/view.html", root), "utf8"),
  "outputs/view.js": await bundle("src/view.tsx", "browser", {
    "process.env.NODE_ENV": JSON.stringify("production"),
  }),
  "outputs/workflows.html": await readFile(
    new URL("src/workflows.html", root),
    "utf8"
  ),
  "outputs/workflows.js": await bundle("src/workflows.ts", "browser"),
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
  name: "Documents",
  type: MODULE_MIME,
});
const { content } = artifact;
if (!(content && "tree" in content)) {
  throw new Error("The Documents release has no Content");
}
const module = {
  artifactId: artifact.id,
  id: moduleIdSchema.parse(DOCUMENTS_MODULE_ID),
};
const version = defineModuleVersion({ artifact, content, manifest, module });
const encoded = await encodeModulePackage({
  artifact,
  content,
  files: bytes,
  module,
  version,
});
await mkdir(new URL("./", DOCUMENTS_PACKAGE_PATH), { recursive: true });
await writeFile(DOCUMENTS_PACKAGE_PATH, encoded);
process.stdout.write(
  `Built ${DOCUMENTS_PACKAGE_PATH.pathname} (${String(encoded.length)} characters)\n`
);
