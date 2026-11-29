import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ArtifactSubstrate,
  Artifacts,
  ContentId,
  FileInputs,
} from "@foundry/artifacts";
import { digestTree } from "@foundry/artifacts";
import type { StorageNode, StorageTree } from "@foundry/core/storage";
import { sha256Hex } from "@foundry/lib/digest";
import { bytesToBase64 } from "@foundry/lib/encoding";
import { canonicalizeJson } from "@foundry/lib/json";
import {
  defineModule,
  defineModuleVersion,
  encodeModulePackage,
  MODULE_CONTENT_MANIFEST_PATH,
  type Module,
  type ModuleVersion,
  moduleIdSchema,
} from "@foundry/modules";
import { moduleFixture, PROGRAM_FILES, VALID_MANIFEST } from "./module-fixture";

export interface SourceEnvelope {
  artifact: { id: string; name: string; type: string };
  content: {
    blobs: Record<string, string>;
    createdAt: string;
    digest: string;
    manifest: { program: { entry: string }; capabilities: unknown[] };
    manifestDigest: string;
    tag: string;
    tree: Record<string, StorageNode>;
  };
  format: string;
  module: { id: string };
}

export function overridingArtifacts(
  artifacts: Artifacts,
  overrides: Partial<ArtifactSubstrate>
): ArtifactSubstrate {
  return new Proxy(artifacts, {
    get(target, property, receiver) {
      if (Object.hasOwn(overrides, property)) {
        return overrides[property as keyof ArtifactSubstrate];
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export async function encodeVersion(
  artifacts: Pick<ArtifactSubstrate, "get" | "getContent" | "readFile">,
  module: Module,
  version: ModuleVersion
): Promise<string> {
  const artifact = await artifacts.get(version.artifactId);
  const content = await artifacts.getContent(version.contentId);
  if (artifact === null || content === null) {
    throw new Error("Version to encode is missing");
  }
  return encodeModulePackage({
    artifact,
    content,
    files: await treeBytes(artifacts, content.id, content.tree),
    module,
    version,
  });
}

async function treeBytes(
  artifacts: Pick<ArtifactSubstrate, "readFile">,
  contentId: ContentId,
  tree: StorageTree
): Promise<Record<string, Uint8Array>> {
  const bytes: Record<string, Uint8Array> = {};
  for (const [path, node] of Object.entries(tree)) {
    if (node.type === "file") {
      const file = await artifacts.readFile(contentId, path);
      if (file !== null) {
        bytes[path] = file.blob;
      }
    }
  }
  return bytes;
}

export async function packagedFixture(
  options: {
    readonly artifactId?: string;
    readonly files?: FileInputs;
    readonly manifest?: unknown;
    readonly moduleId?: string;
    readonly tag?: string;
  } = {}
) {
  const fixture = await moduleFixture({
    ...(options.artifactId === undefined
      ? {}
      : { artifactId: options.artifactId }),
    ...(options.files === undefined ? {} : { files: options.files }),
    ...(options.tag === undefined ? {} : { tag: options.tag }),
  });
  const module = defineModule({
    artifact: fixture.artifact,
    id: moduleIdSchema.parse(options.moduleId ?? "packaged"),
  });
  const version = defineModuleVersion({
    artifact: fixture.artifact,
    content: fixture.content,
    manifest: options.manifest ?? VALID_MANIFEST,
    module,
  });
  const encoded = await encodeModulePackage({
    artifact: fixture.artifact,
    content: fixture.content,
    files: fixture.bytes,
    module,
    version,
  });
  return { ...fixture, encoded, module, version };
}

export function embeddingManifest(manifest: unknown): FileInputs {
  return {
    ...PROGRAM_FILES,
    [MODULE_CONTENT_MANIFEST_PATH]: {
      bytes: JSON.stringify(manifest),
      mime: "application/json",
    },
  };
}

export async function alteredPackage(
  encoded: string,
  alter: (envelope: SourceEnvelope) => void | Promise<void>,
  options: { readonly redigest?: boolean } = {}
): Promise<string> {
  const envelope = JSON.parse(encoded) as SourceEnvelope;
  await alter(envelope);
  if (options.redigest === true) {
    envelope.content.digest = await digestTree(envelope.content.tree);
  }
  return canonicalizeJson(envelope);
}

export async function addBlob(
  envelope: SourceEnvelope,
  bytes: Uint8Array
): Promise<string> {
  const digest = await sha256Hex(bytes);
  envelope.content.blobs[digest] = bytesToBase64(bytes);
  return digest;
}

export async function withTempDirectory<T>(
  work: (root: string) => Promise<T>
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "module-source-"));
  try {
    return await work(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}
