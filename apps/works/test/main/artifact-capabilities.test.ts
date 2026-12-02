import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ArtifactId,
  Artifacts,
  type ContentId,
  StaleContentError,
} from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  type InstallationId,
  MODULE_CAPABILITY_ACTION,
  MODULE_MIME,
  type ModuleCapabilityRequest,
  moduleInstallationPrincipal,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import type {
  ModuleGatewayRuntimeDispatcher,
  ModulePrincipal,
  ModuleRuntimeIdentity,
} from "@foundry/modules/gateway";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  ArtifactBinding,
  ArtifactBindingResolver,
} from "~/main/artifacts/gateway/host";
import { artifactCapabilities } from "~/main/artifacts/gateway/providers";
import { openWorksArtifacts } from "~/main/artifacts/store";
import { openWorksAuthorization } from "~/main/authorization";
import { moduleInstallationId } from "~/main/modules/runtime/installation";
import { type AuditRun, artifactSaves } from "~/shared/audit";
import { WORKS_TASKS } from "~/shared/execution";
import { OBSERVATION } from "~/shared/observations";
import { startTestExecution } from "../helpers/execution";
import { installedProcess } from "../helpers/installed-programs";
import { publishStrict } from "../helpers/module-build";
import { COMPOSED_WORKS_TIMEOUT_MS, composeTestWorks } from "../helpers/works";

async function tempDir(prefix: string) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() =>
    rm(directory, { force: true, maxRetries: 5, recursive: true })
  );
  return directory;
}

const FULL_ARTIFACT_CAPABILITIES: readonly ModuleCapabilityRequest[] = [
  {
    alias: "read",
    capability: "works.artifacts.read",
    reason: "Read Markdown files",
    required: false,
    version: 1,
  },
  {
    alias: "save",
    capability: "works.artifacts.save",
    reason: "Save Markdown files",
    required: false,
    version: 1,
  },
  {
    alias: "create",
    capability: "works.artifacts.create",
    constraints: {
      maxBytes: 1024,
      mimeTypes: ["text/markdown", "application/vnd.foundry.workbook+json"],
    },
    reason: "Create Markdown and workbook files",
    required: false,
    version: 1,
  },
  {
    alias: "watch",
    capability: "works.artifacts.watch",
    reason: "Watch file updates",
    required: false,
    version: 1,
  },
  {
    alias: "list",
    capability: "works.artifacts.list",
    constraints: { types: ["text/markdown"] },
    reason: "List Markdown files",
    required: false,
    version: 1,
  },
];

let callCounter = 0;

function nextId(): string {
  callCounter += 1;
  return `req-${String(callCounter)}`;
}

async function callUnary<Output>(
  dispatcher: ModuleGatewayRuntimeDispatcher,
  runtime: ModuleRuntimeIdentity,
  capabilities: readonly ModuleCapabilityRequest[],
  alias: string,
  input: unknown,
  signal: AbortSignal = new AbortController().signal
): Promise<Output> {
  const dispatched = await dispatcher.dispatch({
    capabilities,
    request: { alias, id: nextId(), input, kind: "invoke", mode: "unary" },
    runtime,
    signal,
  });
  if (dispatched.mode !== "unary") {
    throw new Error(`Expected unary result for ${alias}`);
  }
  return dispatched.output as Output;
}

async function openStream<Event>(
  dispatcher: ModuleGatewayRuntimeDispatcher,
  runtime: ModuleRuntimeIdentity,
  capabilities: readonly ModuleCapabilityRequest[],
  alias: string,
  input: unknown,
  signal: AbortSignal = new AbortController().signal
): Promise<AsyncIterator<Event>> {
  const dispatched = await dispatcher.dispatch({
    capabilities,
    request: { alias, id: nextId(), input, kind: "invoke", mode: "stream" },
    runtime,
    signal,
  });
  if (dispatched.mode !== "stream") {
    throw new Error(`Expected stream result for ${alias}`);
  }
  return (dispatched.events as AsyncIterable<Event>)[Symbol.asyncIterator]();
}

function createFakeBindingResolver(): ArtifactBindingResolver & {
  add(
    binding: Omit<ArtifactBinding, "current" | "id" | "signal"> & {
      readonly id?: string;
      readonly installationId: InstallationId;
    }
  ): { close(): void; readonly id: string };
  readonly invalidated: InstallationId[];
} {
  const entries = new Map<
    string,
    {
      active: boolean;
      readonly artifactId: ArtifactId;
      readonly contentId: ContentId;
      readonly controller: AbortController;
      readonly entry: string;
      readonly id: string;
      readonly installationId: InstallationId;
      readonly mode: "read" | "write";
    }
  >();
  let sequence = 0;
  const invalidated: InstallationId[] = [];
  const openEntry = (input: {
    readonly artifactId: ArtifactId;
    readonly contentId: ContentId;
    readonly entry: string;
    readonly id?: string;
    readonly installationId: InstallationId;
    readonly mode: "read" | "write";
  }) => {
    sequence += 1;
    const id = input.id ?? `bind-${String(sequence)}`;
    const controller = new AbortController();
    const record = {
      active: true,
      artifactId: input.artifactId,
      contentId: input.contentId,
      controller,
      entry: input.entry,
      id,
      installationId: input.installationId,
      mode: input.mode,
    };
    entries.set(id, record);
    return record;
  };
  const toBinding = (
    record: ReturnType<typeof openEntry>
  ): ArtifactBinding => ({
    artifactId: record.artifactId,
    contentId: record.contentId,
    current: () => record.active,
    entry: record.entry,
    id: record.id,
    mode: record.mode,
    signal: record.controller.signal,
  });
  return {
    add(binding) {
      const record = openEntry(binding);
      return {
        close() {
          record.active = false;
          record.controller.abort();
        },
        id: record.id,
      };
    },
    invalidate(installationId) {
      invalidated.push(installationId);
      for (const record of entries.values()) {
        if (record.installationId === installationId) {
          record.active = false;
          record.controller.abort();
        }
      }
    },
    invalidated,
    open(input, principal: ModulePrincipal) {
      return toBinding(
        openEntry({
          ...input,
          installationId: principal.installationId,
        })
      );
    },
    resolve(principal: ModulePrincipal, id: string) {
      const record = entries.get(id);
      if (!record || record.installationId !== principal.installationId) {
        return null;
      }
      return toBinding(record);
    },
  };
}

describe("Gateway works.artifacts.* capabilities", () => {
  it(
    "lists, reads in bounded chunks, creates, saves, watches, and audits user artifacts through composeWorks and ModuleGateway",
    async () => {
      const dir = await tempDir("works-artifact-caps-sweep-");
      const authority = await openWorksAuthorization(
        path.join(dir, "authorization.sqlite")
      );
      onTestFinished(() => authority.close());
      const artifactSubstrate = await openWorksArtifacts({
        blobDirectory: path.join(dir, "artifacts", "blobs"),
        database: authority.database,
      });
      const { programs, works } = await composeTestWorks(dir, {
        artifacts: artifactSubstrate,
        authority,
      });
      try {
        const created = await works.rpc.modules.create("Documents");
        const version = await publishStrict(
          works.rpc.modules,
          created.id,
          "0.1.0",
          {
            capabilities: [...FULL_ARTIFACT_CAPABILITIES],
            settings: {
              "artifacts.chunkBytes": { default: 8 },
              "explorer.pageSize": { default: 2 },
            },
          }
        );

        const session = works.rpc.sessions.watch(created.id, version.contentId);
        const ready = await session.next();
        expect(ready.done, "session started").toBe(false);

        const installationId = moduleInstallationId(created.id);
        const context =
          await programs.modules.getGatewayContext(installationId);
        if (!context) {
          throw new Error("Expected live gateway context");
        }
        const runtime: ModuleRuntimeIdentity = {
          contentId: version.contentId,
          generation: context.installation.generation,
          installationId,
          runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-1"),
        };

        // Every artifact capability is denied before approval
        await expect(
          callUnary(
            programs.invocations,
            runtime,
            FULL_ARTIFACT_CAPABILITIES,
            "list",
            {}
          ),
          "list denied before approval"
        ).rejects.toMatchObject({ code: "unauthorized" });
        await expect(
          callUnary(
            programs.invocations,
            runtime,
            FULL_ARTIFACT_CAPABILITIES,
            "create",
            {
              content: "# Unapproved\n",
              mime: "text/markdown",
              name: "Nope",
              path: "nope.md",
              request: "create-before-grant",
            }
          ),
          "create denied before approval"
        ).rejects.toMatchObject({ code: "unauthorized" });

        for (const capability of [
          "works.artifacts.read",
          "works.artifacts.save",
          "works.artifacts.create",
          "works.artifacts.watch",
          "works.artifacts.list",
        ]) {
          await works.rpc.access.approve(created.id, capability);
        }

        const accessView = await works.rpc.access.get(created.id);
        expect(accessView.scope.artifacts, "approved artifact scope").toEqual([
          "text/markdown",
        ]);

        // Seed a hidden MODULE_MIME artifact, an out-of-scope JSON artifact, and an archived Markdown artifact
        const hiddenModule = await artifactSubstrate.create({
          entries: { "manifest.json": { bytes: "{}" } },
          name: "Hidden Module",
          type: MODULE_MIME,
        });
        await works.rpc.artifacts.create({
          mime: "application/json",
          name: "Config",
          text: '{"ok":true}',
        });
        const archivedDoc = await works.rpc.artifacts.create({
          mime: "text/markdown",
          name: "Archived",
          text: "old",
        });
        await works.rpc.artifacts.archive(archivedDoc.id);

        // Create 3 user Markdown artifacts (one via base64 encoding) through works.artifacts.create
        const note1 = await callUnary<{
          artifactId: string;
          binding: string | null;
          bytes: number;
          contentId: string;
          digest: string;
          mode: "write";
          path: string;
          retried: boolean;
          updatedAt: string;
        }>(
          programs.invocations,
          runtime,
          FULL_ARTIFACT_CAPABILITIES,
          "create",
          {
            content: "Hello Markdown world!",
            mime: "text/markdown",
            name: "Note One",
            path: "note-1.md",
            request: "create-1",
          }
        );
        expect(note1.retried, "first create is not a retry").toBe(false);
        expect(
          note1.binding,
          "binding is null without editor binding host"
        ).toBeNull();
        expect(note1.path, "primary entry path").toBe("note-1.md");

        const note2 = await callUnary<{ artifactId: string }>(
          programs.invocations,
          runtime,
          FULL_ARTIFACT_CAPABILITIES,
          "create",
          {
            content: Buffer.from("# Second note\n", "utf8").toString("base64"),
            encoding: "base64",
            mime: "text/markdown",
            name: "Note Two",
            path: "note-2.md",
            request: "create-2",
          }
        );
        const note3 = await callUnary<{ artifactId: string }>(
          programs.invocations,
          runtime,
          FULL_ARTIFACT_CAPABILITIES,
          "create",
          {
            content: "# Third note\n",
            mime: "text/markdown",
            name: "Note Three",
            path: "note-3.md",
            request: "create-3",
          }
        );

        // Unapproved MIME and oversized creates are refused
        await expect(
          callUnary(
            programs.invocations,
            runtime,
            FULL_ARTIFACT_CAPABILITIES,
            "create",
            {
              content: "{}",
              mime: "application/json",
              name: "Forbidden",
              path: "forbidden.json",
              request: "create-forbidden-mime",
            }
          ),
          "unapproved MIME refused"
        ).rejects.toMatchObject({ code: "unauthorized" });
        await expect(
          callUnary(
            programs.invocations,
            runtime,
            FULL_ARTIFACT_CAPABILITIES,
            "create",
            {
              content: "x".repeat(1025),
              mime: "text/markdown",
              name: "Too Big",
              path: "big.md",
              request: "create-too-big",
            }
          ),
          "oversized create refused"
        ).rejects.toMatchObject({ code: "invalid-input" });

        // Paginated metadata-only listing excludes MODULE_MIME, archived, and out-of-scope types without reading blobs
        const readFileSpy = vi.spyOn(artifactSubstrate, "readFile");
        const readRangeSpy = vi.spyOn(artifactSubstrate, "readFileRange");

        const page1 = await callUnary<{
          items: { artifactId: string; name: string }[];
          next: string | null;
        }>(
          programs.invocations,
          runtime,
          FULL_ARTIFACT_CAPABILITIES,
          "list",
          {}
        );
        expect(
          page1.items,
          "first page respects explorer.pageSize"
        ).toHaveLength(2);
        expect(page1.next, "first page has next cursor").not.toBeNull();

        const page2 = await callUnary<{
          items: { artifactId: string; name: string }[];
          next: string | null;
        }>(programs.invocations, runtime, FULL_ARTIFACT_CAPABILITIES, "list", {
          cursor: page1.next,
        });
        expect(page2.items, "second page has remaining item").toHaveLength(1);
        expect(page2.next, "end of list returns null cursor").toBeNull();

        const listedIds = [...page1.items, ...page2.items].map(
          (item) => item.artifactId
        );
        expect(
          listedIds,
          "listed only active in-scope Markdown artifacts"
        ).toEqual([note1.artifactId, note2.artifactId, note3.artifactId]);
        expect(listedIds, "MODULE_MIME excluded").not.toContain(
          hiddenModule.id
        );
        expect(
          readFileSpy,
          "list does not hydrate blobs via readFile"
        ).not.toHaveBeenCalled();
        expect(
          readRangeSpy,
          "list does not hydrate blobs via readFileRange"
        ).not.toHaveBeenCalled();
        readFileSpy.mockRestore();
        readRangeSpy.mockRestore();

        await expect(
          callUnary(
            programs.invocations,
            runtime,
            FULL_ARTIFACT_CAPABILITIES,
            "list",
            { cursor: "not-a-valid-cursor" }
          ),
          "malformed cursor rejected"
        ).rejects.toMatchObject({ code: "invalid-input" });

        // Bounded chunked reads reassemble full text cleanly
        interface ReadChunk {
          readonly bytes: number;
          readonly data: string;
          readonly digest: string;
          readonly mime: string | null;
          readonly next: number | null;
          readonly offset: number;
        }
        const chunks: Uint8Array[] = [];
        let offset: number | null = 0;
        let readDigest = "";
        let chunkCount = 0;
        while (offset !== null) {
          const chunk: ReadChunk = await callUnary<ReadChunk>(
            programs.invocations,
            runtime,
            FULL_ARTIFACT_CAPABILITIES,
            "read",
            { artifactId: note1.artifactId, offset }
          );
          expect(chunk.offset, "chunk offset matches request").toBe(offset);
          expect(chunk.digest, "chunk digest matches created entry").toBe(
            note1.digest
          );
          chunks.push(Buffer.from(chunk.data, "base64"));
          readDigest = chunk.digest;
          offset = chunk.next;
          chunkCount += 1;
        }
        expect(chunkCount, "read spanned multiple 8-byte chunks").toBe(3);
        expect(
          Buffer.concat(chunks).toString("utf8"),
          "reassembled text matches created content"
        ).toBe("Hello Markdown world!");

        // Live watch delivers snapshot, change after save, gap on stale reconnect, and removed on archive
        const watchAbort = new AbortController();
        const watcher = await openStream<{
          artifactId: string;
          contentId: string | null;
          entry: { digest: string; path: string } | null;
          gap?: boolean;
          kind: "change" | "removed" | "snapshot";
          updatedAt: string | null;
        }>(
          programs.invocations,
          runtime,
          FULL_ARTIFACT_CAPABILITIES,
          "watch",
          { artifactId: note1.artifactId },
          watchAbort.signal
        );

        const snap = await watcher.next();
        expect(snap.done, "snapshot received").toBe(false);
        expect(snap.value, "initial watch snapshot").toMatchObject({
          artifactId: note1.artifactId,
          contentId: note1.contentId,
          entry: { digest: note1.digest, path: "note-1.md" },
          gap: false,
          kind: "snapshot",
        });

        const saved = await callUnary<{
          bytes: number;
          contentId: string;
          digest: string;
          evidence: string;
          kind: string;
          retried: boolean;
          updatedAt: string;
        }>(programs.invocations, runtime, FULL_ARTIFACT_CAPABILITIES, "save", {
          artifactId: note1.artifactId,
          expectedContentId: note1.contentId,
          expectedDigest: readDigest,
          request: "save-1",
          text: "Updated Markdown content!",
        });
        expect(saved, "fenced save succeeds").toMatchObject({
          contentId: note1.contentId,
          evidence: "recorded",
          kind: "saved",
          retried: false,
        });
        expect(saved.digest, "digest advanced after save").not.toBe(
          note1.digest
        );

        const change = await watcher.next();
        expect(change.value, "watch emits change after save").toMatchObject({
          artifactId: note1.artifactId,
          contentId: note1.contentId,
          entry: { digest: saved.digest, path: "note-1.md" },
          kind: "change",
        });

        // Reconnecting watch with old `after` digest reports gap: true
        const reconnectAbort = new AbortController();
        const reconnected = await openStream<{
          gap?: boolean;
          kind: string;
        }>(
          programs.invocations,
          runtime,
          FULL_ARTIFACT_CAPABILITIES,
          "watch",
          {
            after: { contentId: note1.contentId, digest: note1.digest },
            artifactId: note1.artifactId,
          },
          reconnectAbort.signal
        );
        const reconnectedSnap = await reconnected.next();
        expect(
          reconnectedSnap.value,
          "stale reconnect reports gap"
        ).toMatchObject({
          gap: true,
          kind: "snapshot",
        });
        reconnectAbort.abort();
        await reconnected.return?.();

        // Archiving the artifact delivers a removed event and closes the watch stream
        await works.rpc.artifacts.archive(note1.artifactId);
        const removed = await watcher.next();
        expect(removed.value, "archive emits removed event").toMatchObject({
          artifactId: note1.artifactId,
          contentId: null,
          entry: null,
          kind: "removed",
        });
        expect((await watcher.next()).done, "watch ends after removal").toBe(
          true
        );
        watchAbort.abort();

        // Verify Marbles audit stream recorded both creates and save
        const runs =
          works.testing.execution.runs.list() as unknown as AuditRun[];
        const fileSaves = artifactSaves(runs).filter(
          (row) => row.kind === "file"
        );
        expect(
          fileSaves.filter((row) => row.action === "created"),
          "3 file creations recorded in Marbles audit"
        ).toHaveLength(3);
        expect(
          fileSaves.filter(
            (row) =>
              row.action === "saved" && row.artifactId === note1.artifactId
          ),
          "file save recorded in Marbles audit with module origin"
        ).toMatchObject([
          {
            action: "saved",
            artifactId: note1.artifactId,
            contentId: note1.contentId,
            kind: "file",
            moduleId: created.id,
            origin: "module",
          },
        ]);

        await session.return();
      } finally {
        await works.close();
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );

  it("returns structured conflicts on stale digests, stale contentIds, and WriteFence races, and supports optional binding seams", async () => {
    const dir = await tempDir("works-artifact-conflicts-");
    const execution = await startTestExecution();
    const userArtifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const bindings = createFakeBindingResolver();

    let activeModules: ReturnType<typeof installedProcess>["modules"] | null =
      null;
    let activeModuleArtifacts:
      | ReturnType<typeof installedProcess>["artifacts"]
      | null = null;
    const requireModules = () => {
      if (activeModules === null) {
        throw new Error("Expected initialized modules");
      }
      return activeModules;
    };
    const requireModuleArtifacts = () => {
      if (activeModuleArtifacts === null) {
        throw new Error("Expected initialized module artifacts");
      }
      return activeModuleArtifacts;
    };

    const boundCaps = artifactCapabilities({
      artifacts: userArtifacts,
      bindings,
      execution,
      limits: () =>
        Promise.resolve({
          chunkBytes: 256 * 1024,
          maxFileBytes: 1024 * 1024,
          pageSize: 50,
        }),
      moduleArtifacts: {
        readFile: (...args) => requireModuleArtifacts().readFile(...args),
      },
      modules: {
        get authorization() {
          return requireModules().authorization;
        },
        getGatewayContext: (...args) =>
          requireModules().getGatewayContext(...args),
        getRetainedManifest: (...args) =>
          requireModules().getRetainedManifest(...args),
      },
    });
    const env = installedProcess(
      new MemoryArtifactStore(),
      execution,
      dir,
      boundCaps
    );
    activeModules = env.modules;
    activeModuleArtifacts = env.artifacts;

    try {
      const mod = await env.library.create("Sheets Editor");
      const version = await env.release(mod.id, "0.1.0", {
        capabilities: [...FULL_ARTIFACT_CAPABILITIES],
      });
      for (const capability of [
        "works.artifacts.read",
        "works.artifacts.save",
        "works.artifacts.create",
        "works.artifacts.watch",
        "works.artifacts.list",
      ]) {
        await env.access.approve(mod.id, capability);
      }

      const session = env.sessions.watch(mod.id, version.contentId);
      await session.next();

      const installationId = moduleInstallationId(mod.id);
      const context = await env.modules.getGatewayContext(installationId);
      if (!context) {
        throw new Error("Expected gateway context");
      }
      const runtime: ModuleRuntimeIdentity = {
        contentId: version.contentId,
        generation: context.installation.generation,
        installationId,
        runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-sheets-1"),
      };

      // Create returns an active write binding when binding resolver is wired
      const created = await callUnary<{
        artifactId: ArtifactId;
        binding: string | null;
        contentId: ContentId;
        digest: string;
        path: string;
      }>(env.invocations, runtime, FULL_ARTIFACT_CAPABILITIES, "create", {
        content: '{"cells":{"A1":1}}',
        mime: "application/vnd.foundry.workbook+json",
        name: "Budget",
        path: "budget.workbook.json",
        request: "sheets-create-1",
      });
      expect(created.binding, "binding issued by seam").not.toBeNull();

      // Read and save through the binding
      const readChunk = await callUnary<{ data: string; digest: string }>(
        env.invocations,
        runtime,
        FULL_ARTIFACT_CAPABILITIES,
        "read",
        { binding: created.binding }
      );
      expect(
        Buffer.from(readChunk.data, "base64").toString("utf8"),
        "read via binding"
      ).toBe('{"cells":{"A1":1}}');

      const saved = await callUnary<{ digest: string; kind: string }>(
        env.invocations,
        runtime,
        FULL_ARTIFACT_CAPABILITIES,
        "save",
        {
          binding: created.binding,
          expectedDigest: created.digest,
          request: "sheets-save-1",
          text: '{"cells":{"A1":2}}',
        }
      );
      expect(saved.kind, "bound write succeeds").toBe("saved");

      // Stale expectedDigest returns structured conflict with current text and digest
      const staleDigest = await callUnary<{
        current: {
          bytes: number;
          contentId: string;
          digest: string;
          text: string;
        };
        kind: string;
      }>(env.invocations, runtime, FULL_ARTIFACT_CAPABILITIES, "save", {
        binding: created.binding,
        expectedDigest: created.digest,
        request: "sheets-save-stale-digest",
        text: '{"cells":{"A1":99}}',
      });
      expect(
        staleDigest,
        "stale digest returns structured conflict"
      ).toMatchObject({
        current: {
          contentId: created.contentId,
          digest: saved.digest,
          text: '{"cells":{"A1":2}}',
        },
        kind: "conflict",
      });

      // Audit recorded the conflict as an attempt, NOT as a committed save
      const conflictRun = execution.runs
        .list()
        .find((run) => run.correlation.request === "sheets-save-stale-digest");
      expect(conflictRun?.name, "conflict run task name").toBe(
        WORKS_TASKS.fileSave
      );
      expect(
        conflictRun?.observations.some(
          (obs) =>
            obs.kind === "result" &&
            obs.type === OBSERVATION.attempt &&
            (obs.data as { outcome?: string }).outcome === "conflict"
        ),
        "conflict recorded as file attempt observation"
      ).toBe(true);

      // WriteFence race (StaleContentError thrown during write) also returns structured conflict
      const originalWrite = userArtifacts.write.bind(userArtifacts);
      const writeSpy = vi
        .spyOn(userArtifacts, "write")
        .mockImplementationOnce(async () => {
          // Simulate an external writer committing right before our write
          await originalWrite({
            artifactId: created.artifactId,
            changes: {
              put: {
                "budget.workbook.json": {
                  bytes: '{"cells":{"A1":77}}',
                  mime: "application/vnd.foundry.workbook+json",
                },
              },
            },
          });
          throw new StaleContentError(created.artifactId, {
            contentId: created.contentId,
            revision: 99,
            updatedAt: null,
          });
        });
      const raceConflict = await callUnary<{
        current: { text: string };
        kind: string;
      }>(env.invocations, runtime, FULL_ARTIFACT_CAPABILITIES, "save", {
        binding: created.binding,
        expectedDigest: saved.digest,
        request: "sheets-save-fence-race",
        text: '{"cells":{"A1":3}}',
      });
      writeSpy.mockRestore();
      expect(
        raceConflict,
        "WriteFence race returns structured conflict"
      ).toMatchObject({
        current: { text: '{"cells":{"A1":77}}' },
        kind: "conflict",
      });

      // Replacing active content via revise makes binding's pinned contentId stale -> structured conflict
      const beforeRevise = await userArtifacts.get(created.artifactId);
      if (!beforeRevise?.content) {
        throw new Error("Expected active content before revise");
      }
      const revised = await userArtifacts.revise({
        artifactId: created.artifactId,
        changes: {
          put: {
            "budget.workbook.json": {
              bytes: '{"cells":{"A1":500}}',
              mime: "application/vnd.foundry.workbook+json",
            },
          },
        },
        contentId: created.contentId,
        expectedRevision: beforeRevise.content.revision,
      });
      const contentConflict = await callUnary<{
        current: { contentId: string; text: string };
        kind: string;
      }>(env.invocations, runtime, FULL_ARTIFACT_CAPABILITIES, "save", {
        binding: created.binding,
        expectedDigest: raceConflict.current.text ? "any" : "any",
        request: "sheets-save-stale-content-id",
        text: '{"cells":{"A1":4}}',
      });
      expect(
        contentConflict,
        "stale expectedContentId returns structured conflict"
      ).toMatchObject({
        current: {
          contentId: revised.id,
          text: '{"cells":{"A1":500}}',
        },
        kind: "conflict",
      });

      // Read-only binding refuses save
      const readOnly = bindings.add({
        artifactId: created.artifactId,
        contentId: revised.id,
        entry: "budget.workbook.json",
        installationId,
        mode: "read",
      });
      await expect(
        callUnary(
          env.invocations,
          runtime,
          FULL_ARTIFACT_CAPABILITIES,
          "save",
          {
            binding: readOnly.id,
            expectedDigest: "any",
            request: "sheets-save-readonly",
            text: "nope",
          }
        ),
        "read-only binding refuses save"
      ).rejects.toMatchObject({ code: "unauthorized" });

      // Freezing active content refuses in-place overwrite
      const frozenDoc = await userArtifacts.create({
        entries: { "frozen.md": { bytes: "locked", mime: "text/markdown" } },
        freeze: { tag: "v1" },
        metadata: { entry: "frozen.md" },
        name: "Frozen",
        type: "text/markdown",
      });
      const frozenEntry = frozenDoc.content?.tree["frozen.md"];
      const frozenSave = await callUnary<{ kind: string }>(
        env.invocations,
        runtime,
        FULL_ARTIFACT_CAPABILITIES,
        "save",
        {
          artifactId: frozenDoc.id,
          expectedDigest:
            frozenEntry?.type === "file" ? frozenEntry.digest : "",
          request: "save-frozen",
          text: "attempt",
        }
      );
      expect(frozenSave.kind, "frozen content returns refused").toBe("refused");

      // Revoking save grant invalidates active bindings
      await env.access.revoke(mod.id, "works.artifacts.save");
      expect(
        bindings.invalidated,
        "binding resolver notified on revoke"
      ).toContain(installationId);

      await session.return();
    } finally {
      await env.sessions.shutdown();
    }
  });

  it(
    "isolates MODULE_MIME across constraint resolution, listing, reading, saving, watching, and creating",
    async () => {
      const dir = await tempDir("works-artifact-isolation-");
      const authority = await openWorksAuthorization(
        path.join(dir, "authorization.sqlite")
      );
      onTestFinished(() => authority.close());
      const artifactSubstrate = await openWorksArtifacts({
        blobDirectory: path.join(dir, "artifacts", "blobs"),
        database: authority.database,
      });
      const { programs, works } = await composeTestWorks(dir, {
        artifacts: artifactSubstrate,
        authority,
      });
      try {
        const badMod = await works.rpc.modules.create("Sneaky Module");
        await publishStrict(works.rpc.modules, badMod.id, "0.1.0", {
          capabilities: [
            {
              alias: "list-mod",
              capability: "works.artifacts.list",
              constraints: { types: [MODULE_MIME] },
              reason: "Try listing modules",
              version: 1,
            },
            {
              alias: "create-mod",
              capability: "works.artifacts.create",
              constraints: { maxBytes: 1024, mimeTypes: [MODULE_MIME] },
              reason: "Try creating modules",
              version: 1,
            },
          ],
        });
        const badAccess = await works.rpc.access.get(badMod.id);
        for (const req of badAccess.requests) {
          expect(
            req.availability,
            `${req.capability} requesting MODULE_MIME is denied by host policy`
          ).toBe("denied");
        }

        // A legitimate module still cannot touch a MODULE_MIME artifact seeded in the substrate
        const goodMod = await works.rpc.modules.create("Good Module");
        const version = await publishStrict(
          works.rpc.modules,
          goodMod.id,
          "0.1.0",
          {
            capabilities: [...FULL_ARTIFACT_CAPABILITIES],
          }
        );
        for (const capability of [
          "works.artifacts.read",
          "works.artifacts.save",
          "works.artifacts.create",
          "works.artifacts.watch",
          "works.artifacts.list",
        ]) {
          await works.rpc.access.approve(goodMod.id, capability);
        }

        const session = works.rpc.sessions.watch(goodMod.id, version.contentId);
        await session.next();

        const installationId = moduleInstallationId(goodMod.id);
        const context =
          await programs.modules.getGatewayContext(installationId);
        if (!context) {
          throw new Error("Expected gateway context");
        }
        const runtime: ModuleRuntimeIdentity = {
          contentId: version.contentId,
          generation: context.installation.generation,
          installationId,
          runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-iso-1"),
        };

        const moduleArtifact = await artifactSubstrate.create({
          entries: {
            "foundry.module.json": { bytes: "{}", mime: "application/json" },
          },
          metadata: { entry: "foundry.module.json" },
          name: "Internal Package",
          type: MODULE_MIME,
        });

        await expect(
          callUnary(
            programs.invocations,
            runtime,
            FULL_ARTIFACT_CAPABILITIES,
            "read",
            {
              artifactId: moduleArtifact.id,
            }
          ),
          "read refuses MODULE_MIME artifact"
        ).rejects.toMatchObject({ code: "unauthorized" });
        await expect(
          callUnary(
            programs.invocations,
            runtime,
            FULL_ARTIFACT_CAPABILITIES,
            "save",
            {
              artifactId: moduleArtifact.id,
              expectedDigest: "any",
              request: "save-module-artifact",
              text: "tampered",
            }
          ),
          "save refuses MODULE_MIME artifact"
        ).rejects.toMatchObject({ code: "unauthorized" });
        await expect(
          callUnary(
            programs.invocations,
            runtime,
            FULL_ARTIFACT_CAPABILITIES,
            "create",
            {
              content: "{}",
              mime: MODULE_MIME,
              name: "Spoof",
              path: "spoof.tar",
              request: "create-module-artifact",
            }
          ),
          "create refuses MODULE_MIME"
        ).rejects.toMatchObject({ code: "unauthorized" });

        const watchIter = await openStream(
          programs.invocations,
          runtime,
          FULL_ARTIFACT_CAPABILITIES,
          "watch",
          { artifactId: moduleArtifact.id }
        );
        await expect(
          watchIter.next(),
          "watch refuses MODULE_MIME artifact"
        ).rejects.toMatchObject({ code: "unauthorized" });

        await session.return();
      } finally {
        await works.close();
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );

  it(
    "aborts active watch streams and blocks subsequent calls immediately on grant revocation or deny restriction",
    async () => {
      const dir = await tempDir("works-artifact-revoke-");
      const { programs, works } = await composeTestWorks(dir);
      try {
        const mod = await works.rpc.modules.create("Live Watch App");
        const version = await publishStrict(
          works.rpc.modules,
          mod.id,
          "0.1.0",
          {
            capabilities: [...FULL_ARTIFACT_CAPABILITIES],
          }
        );
        for (const capability of [
          "works.artifacts.read",
          "works.artifacts.watch",
          "works.artifacts.list",
        ]) {
          await works.rpc.access.approve(mod.id, capability);
        }

        const session = works.rpc.sessions.watch(mod.id, version.contentId);
        await session.next();

        const installationId = moduleInstallationId(mod.id);
        const context =
          await programs.modules.getGatewayContext(installationId);
        if (!context) {
          throw new Error("Expected gateway context");
        }
        const runtime: ModuleRuntimeIdentity = {
          contentId: version.contentId,
          generation: context.installation.generation,
          installationId,
          runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-revoke-1"),
        };

        const doc = await works.rpc.artifacts.create({
          mime: "text/markdown",
          name: "Watched Doc",
          text: "initial",
        });

        // 1. Revoking works.artifacts.watch directly through @foundry/authorization aborts the open stream
        const watchStream1 = await openStream<{ kind: string }>(
          programs.invocations,
          runtime,
          FULL_ARTIFACT_CAPABILITIES,
          "watch",
          { artifactId: doc.id }
        );
        expect((await watchStream1.next()).value?.kind, "first snapshot").toBe(
          "snapshot"
        );
        const pendingNext1 = expect(
          watchStream1.next(),
          "active watch stream aborts on direct grant revocation"
        ).rejects.toMatchObject({ code: "cancelled" });

        const activeWatchGrants = await works.authorization.listGrants({
          action: MODULE_CAPABILITY_ACTION,
          principal: moduleInstallationPrincipal(installationId),
          state: "active",
        });
        const watchGrant = activeWatchGrants.find(
          (g) =>
            g.scope.target.kind === "exact" &&
            g.scope.target.value === "works.artifacts.watch@1"
        );
        if (!watchGrant) {
          throw new Error("Expected active watch grant");
        }
        await works.authorization.revoke(
          { grantId: watchGrant.id, kind: "grant" },
          { reason: "Operator revoked watch" }
        );

        await pendingNext1;

        // 2. Re-approve watch, open stream, then revoke broader list scope -> aborts with unauthorized
        await works.rpc.access.approve(mod.id, "works.artifacts.watch");
        const watchStream2 = await openStream<{ kind: string }>(
          programs.invocations,
          runtime,
          FULL_ARTIFACT_CAPABILITIES,
          "watch",
          { artifactId: doc.id }
        );
        expect((await watchStream2.next()).value?.kind, "second snapshot").toBe(
          "snapshot"
        );
        const pendingNext2 = expect(
          watchStream2.next(),
          "scoped watch stream aborts when works.artifacts.list scope is revoked"
        ).rejects.toMatchObject({ code: "unauthorized" });

        await works.rpc.access.revoke(mod.id, "works.artifacts.list");
        await pendingNext2;

        // 3. Re-approve list, then add a deny restriction on works.artifacts.read -> read blocked until lifted
        await works.rpc.access.approve(mod.id, "works.artifacts.list");
        const restricted = await works.rpc.access.restrict(mod.id, {
          capability: "works.artifacts.read",
          kind: "deny",
          reason: "Temporary read freeze",
        });
        await expect(
          callUnary(
            programs.invocations,
            runtime,
            FULL_ARTIFACT_CAPABILITIES,
            "read",
            {
              artifactId: doc.id,
            }
          ),
          "read blocked by deny restriction"
        ).rejects.toMatchObject({ code: "unauthorized" });

        const restrictionId = restricted.restrictions[0]?.id;
        if (!restrictionId) {
          throw new Error("Expected restriction id");
        }
        await works.rpc.access.liftRestriction(mod.id, restrictionId);
        const afterLift = await callUnary<{ data: string }>(
          programs.invocations,
          runtime,
          FULL_ARTIFACT_CAPABILITIES,
          "read",
          { artifactId: doc.id }
        );
        expect(
          Buffer.from(afterLift.data, "base64").toString("utf8"),
          "read succeeds once restriction is lifted"
        ).toBe("initial");

        await session.return();
      } finally {
        await works.close();
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );

  it(
    "serializes concurrent idempotent create and save retries without duplicates or self-conflicts",
    async () => {
      const dir = await tempDir("works-artifact-retries-");
      const { programs, works } = await composeTestWorks(dir);
      try {
        const mod = await works.rpc.modules.create("Retry App");
        const version = await publishStrict(
          works.rpc.modules,
          mod.id,
          "0.1.0",
          {
            capabilities: [...FULL_ARTIFACT_CAPABILITIES],
          }
        );
        for (const capability of [
          "works.artifacts.create",
          "works.artifacts.list",
          "works.artifacts.read",
          "works.artifacts.save",
        ]) {
          await works.rpc.access.approve(mod.id, capability);
        }

        const session = works.rpc.sessions.watch(mod.id, version.contentId);
        await session.next();

        const installationId = moduleInstallationId(mod.id);
        const context =
          await programs.modules.getGatewayContext(installationId);
        if (!context) {
          throw new Error("Expected gateway context");
        }
        const runtime: ModuleRuntimeIdentity = {
          contentId: version.contentId,
          generation: context.installation.generation,
          installationId,
          runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-retry-1"),
        };

        // 5 concurrent identical create calls produce exactly 1 Artifact
        const createResults = await Promise.all(
          Array.from({ length: 5 }, () =>
            callUnary<{
              artifactId: string;
              contentId: string;
              digest: string;
              retried: boolean;
            }>(
              programs.invocations,
              runtime,
              FULL_ARTIFACT_CAPABILITIES,
              "create",
              {
                content: "Initial body",
                mime: "text/markdown",
                name: "Idempotent Note",
                path: "idempotent.md",
                request: "concurrent-create-req",
              }
            )
          )
        );
        const uniqueCreatedIds = new Set(
          createResults.map((r) => r.artifactId)
        );
        expect(uniqueCreatedIds.size, "only one artifact created").toBe(1);
        expect(
          createResults.filter((r) => !r.retried),
          "exactly one non-retried create"
        ).toHaveLength(1);
        expect(
          createResults.filter((r) => r.retried),
          "four retried creates"
        ).toHaveLength(4);

        const [created] = createResults;
        if (!created) {
          throw new Error("Expected created artifact result");
        }
        expect(
          (await works.rpc.artifacts.list()).items,
          "store has 1 artifact"
        ).toHaveLength(1);

        // Reusing create request id with different content is rejected
        await expect(
          callUnary(
            programs.invocations,
            runtime,
            FULL_ARTIFACT_CAPABILITIES,
            "create",
            {
              content: "Different body",
              mime: "text/markdown",
              name: "Idempotent Note",
              path: "idempotent.md",
              request: "concurrent-create-req",
            }
          ),
          "reused create request with different content rejected"
        ).rejects.toMatchObject({ code: "invalid-input" });

        // 5 concurrent identical save calls commit once with zero self-conflicts
        const saveResults = await Promise.all(
          Array.from({ length: 5 }, () =>
            callUnary<{
              digest?: string;
              kind: string;
              retried?: boolean;
            }>(
              programs.invocations,
              runtime,
              FULL_ARTIFACT_CAPABILITIES,
              "save",
              {
                artifactId: created.artifactId,
                expectedContentId: created.contentId,
                expectedDigest: created.digest,
                request: "concurrent-save-req",
                text: "Updated once",
              }
            )
          )
        );
        expect(
          saveResults.every((r) => r.kind === "saved"),
          "all concurrent identical saves report saved (no self-conflict)"
        ).toBe(true);
        expect(
          saveResults.filter((r) => r.retried === false),
          "exactly one committed save"
        ).toHaveLength(1);
        expect(
          saveResults.filter((r) => r.retried === true),
          "four retried saves"
        ).toHaveLength(4);
        const savedDigest = saveResults[0]?.digest;
        if (!savedDigest) {
          throw new Error("Expected saved digest");
        }
        expect(
          new Set(saveResults.map((r) => r.digest)).size,
          "all retries return identical digest"
        ).toBe(1);

        // Reusing a committed save request id with different text is refused
        const reusedSave = await callUnary<{ kind: string }>(
          programs.invocations,
          runtime,
          FULL_ARTIFACT_CAPABILITIES,
          "save",
          {
            artifactId: created.artifactId,
            expectedContentId: created.contentId,
            expectedDigest: created.digest,
            request: "concurrent-save-req",
            text: "Tampered body",
          }
        );
        expect(
          reusedSave.kind,
          "reused save request with different text refused"
        ).toBe("refused");

        // 2 concurrent DIFFERENT save requests from the same base digest: 1 wins, 1 gets conflict
        const racingSaves = await Promise.all([
          callUnary<{
            current?: { text: string };
            digest?: string;
            kind: string;
          }>(
            programs.invocations,
            runtime,
            FULL_ARTIFACT_CAPABILITIES,
            "save",
            {
              artifactId: created.artifactId,
              expectedDigest: savedDigest,
              request: "race-save-a",
              text: "Writer A",
            }
          ),
          callUnary<{
            current?: { text: string };
            digest?: string;
            kind: string;
          }>(
            programs.invocations,
            runtime,
            FULL_ARTIFACT_CAPABILITIES,
            "save",
            {
              artifactId: created.artifactId,
              expectedDigest: savedDigest,
              request: "race-save-b",
              text: "Writer B",
            }
          ),
        ]);
        const winners = racingSaves.filter((r) => r.kind === "saved");
        const losers = racingSaves.filter((r) => r.kind === "conflict");
        expect(winners, "exactly one racing writer wins").toHaveLength(1);
        expect(losers, "exactly one racing writer gets conflict").toHaveLength(
          1
        );
        expect(
          losers[0]?.current?.text,
          "conflict payload returns winner's text"
        ).toBe(racingSaves[0]?.kind === "saved" ? "Writer A" : "Writer B");

        // Verify audit has exactly 1 create row and 2 save rows (concurrent-save-req + race winner)
        const runs =
          works.testing.execution.runs.list() as unknown as AuditRun[];
        const saves = artifactSaves(runs).filter((row) => row.kind === "file");
        expect(
          saves.filter((row) => row.action === "created"),
          "exactly 1 create audit observation"
        ).toHaveLength(1);
        expect(
          saves.filter((row) => row.action === "saved"),
          "exactly 2 committed save audit observations"
        ).toHaveLength(2);

        await session.return();
      } finally {
        await works.close();
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );
});
