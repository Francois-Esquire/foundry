import type { BoundArtifact, SaveAnswer } from "@foundry/agentic-kit/draft";
import {
  createFakeGateway,
  type FakeGateway,
} from "@foundry/agentic-kit/testing";

export interface FakeMarkdownDoc {
  artifactId: string;
  binding: string;
  contentId: string;
  digest: string;
  mode: "read" | "write";
  name: string;
  path: string;
  text: string;
}

function encodeBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function makeReadChunk(text: string, digest: string) {
  const bytes = new TextEncoder().encode(text).byteLength;
  return {
    bytes,
    data: encodeBase64(text),
    digest,
    mime: "text/markdown",
    next: null,
    offset: 0,
  };
}

export function setupMarkdownGateway(initial: Partial<FakeMarkdownDoc> = {}): {
  readonly doc: FakeMarkdownDoc;
  readonly fake: FakeGateway;
  readonly refs: Map<string, { readonly name: string; readonly text: string }>;
  readonly saves: Record<string, unknown>[];
} {
  const fake = createFakeGateway();
  const doc: FakeMarkdownDoc = {
    artifactId: initial.artifactId ?? "art-doc-1",
    binding: initial.binding ?? "bind-doc-1",
    contentId: initial.contentId ?? "cnt-v1",
    digest: initial.digest ?? "sha256:v1",
    mode: initial.mode ?? "write",
    name: initial.name ?? "Notes.md",
    path: initial.path ?? "notes.md",
    text:
      initial.text ??
      "# Project Plan\n\nInitial overview paragraph.\n\n```ts\nconst x = 1;\n\nconst y = 2;\n```\n\n## Next Steps\n\nShip v1.",
  };
  const refs = new Map<
    string,
    { readonly name: string; readonly text: string }
  >();
  const saves: Record<string, unknown>[] = [];
  let versionCounter = 1;

  fake.handlers.binding = (): BoundArtifact => ({
    artifactId: doc.artifactId,
    binding: doc.binding,
    contentId: doc.contentId,
    entry: {
      bytes: new TextEncoder().encode(doc.text).byteLength,
      digest: doc.digest,
      mime: "text/markdown",
      path: doc.path,
    },
    mode: doc.mode,
    name: doc.name,
    updatedAt: "2026-01-01T00:00:00.000Z",
  });

  fake.handlers.read = (rawInput) => {
    const input = rawInput as { readonly artifactId?: string };
    if (input.artifactId && refs.has(input.artifactId)) {
      const ref = refs.get(input.artifactId);
      if (ref) {
        return makeReadChunk(ref.text, `sha256:${input.artifactId}`);
      }
    }
    return makeReadChunk(doc.text, doc.digest);
  };

  fake.handlers.save = (rawInput): SaveAnswer => {
    const input = rawInput as Record<string, unknown>;
    saves.push(input);
    const expectedDigest = input.expectedDigest as string;
    const expectedContentId = input.expectedContentId as string | undefined;
    if (
      expectedDigest !== doc.digest ||
      (expectedContentId !== undefined && expectedContentId !== doc.contentId)
    ) {
      return {
        current: {
          contentId: doc.contentId,
          digest: doc.digest,
          text: doc.text,
        },
        kind: "conflict",
      };
    }
    versionCounter += 1;
    doc.text = input.text as string;
    doc.contentId = `cnt-v${String(versionCounter)}`;
    doc.digest = `sha256:v${String(versionCounter)}`;
    return {
      bytes: new TextEncoder().encode(doc.text).byteLength,
      contentId: doc.contentId,
      digest: doc.digest,
      evidence: "recorded",
      kind: "saved",
      retried: false,
      updatedAt: "2026-01-01T00:01:00.000Z",
    };
  };

  return { doc, fake, refs, saves };
}
