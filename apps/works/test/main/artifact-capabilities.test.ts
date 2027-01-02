import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Artifacts } from "@foundry/artifacts";
import { nodeFileReader } from "@foundry/artifacts/node";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite";
import {
  MODULE_CAPABILITY_ACTION,
  MODULE_HOST_PRINCIPAL,
  MODULE_MIME,
  moduleCapabilityScope,
  moduleIdSchema,
  moduleInstallationPrincipal,
} from "@foundry/modules";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  ARTIFACT_CAPABILITIES,
  bindingOnly,
  createPolicy,
} from "~/main/artifacts/gateway/contract";
import { openWorksArtifacts } from "~/main/artifacts/store";
import { openWorksAuthorization } from "~/main/authorization";
import { artifactSaves } from "~/shared/audit";
import { WORKS_TASKS } from "~/shared/execution";
import { OBSERVATION } from "~/shared/observations";
import {
  ARTIFACT_CAPABILITY_NAMES,
  type CreatedArtifactResponse,
  createBoundArtifactHarness,
  type ReadChunkResponse,
  startComposedArtifactModule,
  tempDir,
  toAuditRuns,
} from "../helpers/artifact-capabilities";
import { publishStrict } from "../helpers/module-build";
import { COMPOSED_WORKS_TIMEOUT_MS, composeTestWorks } from "../helpers/works";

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
      const composed = await composeTestWorks(dir, {
        artifacts: artifactSubstrate,
        authority,
      });
      const { works } = composed;
      try {
        const { client, mod, ready, session } =
          await startComposedArtifactModule(composed, "Documents", {
            runtimeInstanceId: "runtime-1",
            settings: {
              "artifacts.chunkBytes": { default: 8 },
              "explorer.pageSize": { default: 2 },
            },
          });
        expect(ready.done, "session started").toBe(false);

        await expect(
          client.call("list", {}),
          "list denied before approval"
        ).rejects.toMatchObject({ code: "unauthorized" });
        await expect(
          client.call("create", {
            content: "# Unapproved\n",
            mime: "text/markdown",
            name: "Nope",
            path: "nope.md",
            request: "create-before-grant",
          }),
          "create denied before approval"
        ).rejects.toMatchObject({ code: "unauthorized" });

        for (const capability of ARTIFACT_CAPABILITY_NAMES) {
          await works.rpc.access.approve(mod.id, capability);
        }

        const accessView = await works.rpc.access.get(mod.id);
        expect(accessView.scope.artifacts, "approved artifact scope").toEqual([
          "text/markdown",
        ]);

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

        const note1 = await client.call<CreatedArtifactResponse>("create", {
          content: "Hello Markdown world!",
          mime: "text/markdown",
          name: "Note One",
          path: "note-1.md",
          request: "create-1",
        });
        expect(note1, "first create succeeds").toMatchObject({
          binding: null,
          evidence: "recorded",
          mode: "write",
          path: "note-1.md",
          retried: false,
        });

        const note2 = await client.call<CreatedArtifactResponse>("create", {
          content: Buffer.from("# Second note\n", "utf8").toString("base64"),
          encoding: "base64",
          mime: "text/markdown",
          name: "Note Two",
          path: "note-2.md",
          request: "create-2",
        });
        const note3 = await client.call<CreatedArtifactResponse>("create", {
          content: "# Third note\n",
          mime: "text/markdown",
          name: "Note Three",
          path: "note-3.md",
          request: "create-3",
        });

        await expect(
          client.call("create", {
            content: "{}",
            mime: "application/json",
            name: "Forbidden",
            path: "forbidden.json",
            request: "create-forbidden-mime",
          }),
          "unapproved MIME refused"
        ).rejects.toMatchObject({ code: "unauthorized" });
        await expect(
          client.call("create", {
            content: "x".repeat(1025),
            mime: "text/markdown",
            name: "Too Big",
            path: "big.md",
            request: "create-too-big",
          }),
          "oversized utf8 create refused"
        ).rejects.toMatchObject({ code: "invalid-input" });
        await expect(
          client.call("create", {
            content: Buffer.alloc(1025, 65).toString("base64"),
            encoding: "base64",
            mime: "text/markdown",
            name: "Too Big Base64",
            path: "big-b64.md",
            request: "create-too-big-b64",
          }),
          "oversized base64 create refused before decoding"
        ).rejects.toMatchObject({ code: "invalid-input" });
        await expect(
          client.call("create", {
            content: "not-valid-base64!!!",
            encoding: "base64",
            mime: "text/markdown",
            name: "Bad Base64",
            path: "bad.md",
            request: "create-bad-b64",
          }),
          "invalid base64 create refused"
        ).rejects.toMatchObject({ code: "invalid-input" });

        const readFileSpy = vi.spyOn(artifactSubstrate, "readFile");
        const readRangeSpy = vi.spyOn(artifactSubstrate, "readFileRange");
        const page1 = await client.call<{
          items: { artifactId: string }[];
          next: string | null;
        }>("list", {});
        expect(page1.items, "first page size").toHaveLength(2);
        expect(page1.next, "first page cursor").not.toBeNull();

        const page2 = await client.call<{
          items: { artifactId: string }[];
          next: string | null;
        }>("list", { cursor: page1.next });
        expect(page2.items, "second page size").toHaveLength(1);
        expect(page2.next, "end of list").toBeNull();

        const listedIds = [...page1.items, ...page2.items].map(
          (item) => item.artifactId
        );
        expect(listedIds, "listed active in-scope artifacts").toEqual([
          note1.artifactId,
          note2.artifactId,
          note3.artifactId,
        ]);
        expect(listedIds, "MODULE_MIME excluded").not.toContain(
          hiddenModule.id
        );
        expect(readFileSpy, "list avoids readFile").not.toHaveBeenCalled();
        expect(
          readRangeSpy,
          "list avoids readFileRange"
        ).not.toHaveBeenCalled();
        readFileSpy.mockRestore();
        readRangeSpy.mockRestore();

        await expect(
          client.call("list", { cursor: "not-a-valid-cursor" }),
          "malformed cursor rejected"
        ).rejects.toMatchObject({ code: "invalid-input" });

        const chunks: Uint8Array[] = [];
        let offset: number | null = 0;
        let readDigest = "";
        let chunkCount = 0;
        while (offset !== null) {
          const chunk: ReadChunkResponse = await client.call("read", {
            artifactId: note1.artifactId,
            offset,
          });
          expect(chunk.offset, "chunk offset").toBe(offset);
          expect(chunk.digest, "chunk digest").toBe(note1.digest);
          chunks.push(Buffer.from(chunk.data, "base64"));
          readDigest = chunk.digest;
          offset = chunk.next;
          chunkCount += 1;
        }
        expect(chunkCount, "read spanned 3 chunks").toBe(3);
        expect(Buffer.concat(chunks).toString("utf8"), "reassembled text").toBe(
          "Hello Markdown world!"
        );
        await expect(
          client.call("read", {
            artifactId: note1.artifactId,
            offset: note1.bytes + 1,
          }),
          "read offset beyond entry size rejected"
        ).rejects.toMatchObject({ code: "invalid-input" });

        const watchAbort = new AbortController();
        const watcher = await client.stream(
          "watch",
          { artifactId: note1.artifactId },
          watchAbort.signal
        );
        expect((await watcher.next()).value, "initial snapshot").toMatchObject({
          artifactId: note1.artifactId,
          contentId: note1.contentId,
          entry: { digest: note1.digest, path: "note-1.md" },
          gap: false,
          kind: "snapshot",
        });

        const saved = await client.call<{
          contentId: string;
          digest: string;
          evidence: string;
          kind: string;
          retried: boolean;
        }>("save", {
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
        expect(saved.digest, "digest advanced").not.toBe(note1.digest);
        expect(
          (await watcher.next()).value,
          "watch emits change"
        ).toMatchObject({
          artifactId: note1.artifactId,
          contentId: note1.contentId,
          entry: { digest: saved.digest, path: "note-1.md" },
          kind: "change",
        });

        const reconnectAbort = new AbortController();
        const reconnected = await client.stream(
          "watch",
          {
            after: { contentId: note1.contentId, digest: note1.digest },
            artifactId: note1.artifactId,
          },
          reconnectAbort.signal
        );
        expect(
          (await reconnected.next()).value,
          "stale reconnect reports gap"
        ).toMatchObject({ gap: true, kind: "snapshot" });
        reconnectAbort.abort();
        await reconnected.return?.();

        await works.rpc.artifacts.archive(note1.artifactId);
        expect(
          (await watcher.next()).value,
          "archive emits removed"
        ).toMatchObject({
          artifactId: note1.artifactId,
          contentId: null,
          entry: null,
          kind: "removed",
        });
        expect((await watcher.next()).done, "watch ends after removal").toBe(
          true
        );
        watchAbort.abort();

        const fileSaves = artifactSaves(
          toAuditRuns(works.testing.execution.runs.list())
        ).filter((row) => row.kind === "file");
        expect(
          fileSaves.filter((row) => row.action === "created"),
          "3 file creations audited"
        ).toHaveLength(3);
        expect(
          fileSaves.filter(
            (row) =>
              row.action === "saved" && row.artifactId === note1.artifactId
          ),
          "file save audited with module origin"
        ).toMatchObject([
          {
            action: "saved",
            artifactId: note1.artifactId,
            contentId: note1.contentId,
            kind: "file",
            moduleId: mod.id,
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

  it("handles stale digests, real WriteFence conflicts, oversized conflict fallback, frozen content, and binding seams", async () => {
    const dir = await tempDir("works-artifact-conflicts-");
    const { bindings, env, execution, startApp, userArtifacts } =
      await createBoundArtifactHarness(dir);

    try {
      const { client, installationId, mod, session, version } =
        await startApp("Sheets Editor");

      const created = await client.call<CreatedArtifactResponse>("create", {
        content: '{"cells":{"A1":1}}',
        mime: "application/vnd.foundry.workbook+json",
        name: "Budget",
        path: "budget.workbook.json",
        request: "sheets-create-1",
      });
      expect(created.binding, "binding issued by seam").not.toBeNull();

      const readChunk = await client.call<ReadChunkResponse>("read", {
        binding: created.binding,
      });
      expect(
        Buffer.from(readChunk.data, "base64").toString("utf8"),
        "read via binding"
      ).toBe('{"cells":{"A1":1}}');

      const saved = await client.call<{ digest: string; kind: string }>(
        "save",
        {
          binding: created.binding,
          expectedDigest: created.digest,
          request: "sheets-save-1",
          text: '{"cells":{"A1":2}}',
        }
      );
      expect(saved.kind, "bound write succeeds").toBe("saved");

      const staleDigest = await client.call<{
        current: { contentId: string; digest: string; text: string };
        kind: string;
      }>("save", {
        binding: created.binding,
        expectedDigest: created.digest,
        request: "sheets-save-stale-digest",
        text: '{"cells":{"A1":99}}',
      });
      expect(staleDigest, "stale digest conflict").toMatchObject({
        current: {
          contentId: created.contentId,
          digest: saved.digest,
          text: '{"cells":{"A1":2}}',
        },
        kind: "conflict",
      });

      const conflictRun = execution.runs
        .list()
        .find((run) => run.correlation.request === "sheets-save-stale-digest");
      expect(conflictRun?.name, "conflict run task").toBe(WORKS_TASKS.fileSave);
      expect(
        conflictRun?.observations.some(
          (obs) =>
            obs.kind === "result" &&
            obs.type === OBSERVATION.attempt &&
            (obs.data as { outcome?: string }).outcome === "conflict"
        ),
        "conflict recorded as attempt observation"
      ).toBe(true);

      const originalWrite = userArtifacts.write.bind(userArtifacts);
      let competingWriteInjected = false;
      const writeSpy = vi
        .spyOn(userArtifacts, "write")
        .mockImplementation(async (writeInput) => {
          if (!competingWriteInjected) {
            competingWriteInjected = true;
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
          }
          return await originalWrite(writeInput);
        });
      const raceConflict = await client.call<{
        current: { digest: string; text: string };
        kind: string;
      }>("save", {
        binding: created.binding,
        expectedDigest: saved.digest,
        request: "sheets-save-fence-race",
        text: '{"cells":{"A1":3}}',
      });
      writeSpy.mockRestore();
      expect(
        raceConflict,
        "real competing write triggers WriteFence StaleContentError"
      ).toMatchObject({
        current: { text: '{"cells":{"A1":77}}' },
        kind: "conflict",
      });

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
      expect(
        await client.call("save", {
          binding: created.binding,
          expectedDigest: raceConflict.current.digest,
          request: "sheets-save-stale-content-id",
          text: '{"cells":{"A1":4}}',
        }),
        "stale expectedContentId conflict"
      ).toMatchObject({
        current: { contentId: revised.id, text: '{"cells":{"A1":500}}' },
        kind: "conflict",
      });

      const expandedDoc = await userArtifacts.create({
        entries: {
          "escaped.md": {
            bytes: "\u0000".repeat(200 * 1024),
            mime: "text/markdown",
          },
        },
        metadata: { entry: "escaped.md" },
        name: "Escaped Large",
        type: "text/markdown",
      });
      expect(
        await client.call<{ kind: string }>("save", {
          artifactId: expandedDoc.id,
          expectedDigest: "stale-digest",
          request: "save-oversized-json-conflict",
          text: "replacement",
        }),
        "oversized serialized conflict falls back to stale"
      ).toMatchObject({ kind: "stale" });

      const readOnly = bindings.openEditor({
        artifactId: created.artifactId,
        contentId: revised.id,
        entry: "budget.workbook.json",
        installationId,
        mode: "read",
        release: version.contentId,
      });
      await expect(
        client.call("save", {
          binding: readOnly.id,
          expectedDigest: "any",
          request: "sheets-save-readonly",
          text: "nope",
        }),
        "read-only binding refuses save"
      ).rejects.toMatchObject({ code: "unauthorized" });

      const frozenDoc = await userArtifacts.create({
        entries: { "frozen.md": { bytes: "locked", mime: "text/markdown" } },
        freeze: { tag: "v1" },
        metadata: { entry: "frozen.md" },
        name: "Frozen",
        type: "text/markdown",
      });
      const frozenEntry = frozenDoc.content?.tree["frozen.md"];
      expect(
        await client.call<{ kind: string }>("save", {
          artifactId: frozenDoc.id,
          expectedDigest:
            frozenEntry?.type === "file" ? frozenEntry.digest : "",
          request: "save-frozen",
          text: "attempt",
        }),
        "frozen content returns refused"
      ).toMatchObject({ kind: "refused" });

      await env.access.revoke(mod.id, "works.artifacts.save");
      expect(bindings.invalidated, "bindings invalidated on revoke").toContain(
        installationId
      );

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
      const composed = await composeTestWorks(dir, {
        artifacts: artifactSubstrate,
        authority,
      });
      const { works } = composed;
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
          expect(req.availability, `${req.capability} denies MODULE_MIME`).toBe(
            "denied"
          );
        }

        const { client, session } = await startComposedArtifactModule(
          composed,
          "Good Module",
          {
            approve: ARTIFACT_CAPABILITY_NAMES,
            runtimeInstanceId: "runtime-iso-1",
          }
        );
        const moduleArtifact = await artifactSubstrate.create({
          entries: {
            "foundry.module.json": { bytes: "{}", mime: "application/json" },
          },
          metadata: { entry: "foundry.module.json" },
          name: "Internal Package",
          type: MODULE_MIME,
        });

        await expect(
          client.call("read", { artifactId: moduleArtifact.id }),
          "read refuses MODULE_MIME"
        ).rejects.toMatchObject({ code: "unauthorized" });
        await expect(
          client.call("save", {
            artifactId: moduleArtifact.id,
            expectedDigest: "any",
            request: "save-module-artifact",
            text: "tampered",
          }),
          "save refuses MODULE_MIME"
        ).rejects.toMatchObject({ code: "unauthorized" });
        await expect(
          client.call("create", {
            content: "{}",
            mime: MODULE_MIME,
            name: "Spoof",
            path: "spoof.tar",
            request: "create-module-artifact",
          }),
          "create refuses MODULE_MIME"
        ).rejects.toMatchObject({ code: "unauthorized" });

        const watchIter = await client.stream("watch", {
          artifactId: moduleArtifact.id,
        });
        await expect(
          watchIter.next(),
          "watch refuses MODULE_MIME"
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
      const composed = await composeTestWorks(dir);
      const { works } = composed;
      try {
        const { client, installationId, mod, session } =
          await startComposedArtifactModule(composed, "Live Watch App", {
            approve: [
              "works.artifacts.read",
              "works.artifacts.watch",
              "works.artifacts.list",
            ],
            runtimeInstanceId: "runtime-revoke-1",
          });
        const doc = await works.rpc.artifacts.create({
          mime: "text/markdown",
          name: "Watched Doc",
          text: "initial",
        });

        const watchStream1 = await client.stream("watch", {
          artifactId: doc.id,
        });
        expect((await watchStream1.next()).value?.kind, "first snapshot").toBe(
          "snapshot"
        );
        const pendingNext1 = expect(
          watchStream1.next(),
          "watch aborts on direct grant revocation"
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

        await works.rpc.access.approve(mod.id, "works.artifacts.watch");
        const watchStream2 = await client.stream("watch", {
          artifactId: doc.id,
        });
        expect((await watchStream2.next()).value?.kind, "second snapshot").toBe(
          "snapshot"
        );
        const pendingNext2 = expect(
          watchStream2.next(),
          "scoped watch aborts when list scope is revoked"
        ).rejects.toMatchObject({ code: "unauthorized" });
        await works.rpc.access.revoke(mod.id, "works.artifacts.list");
        await pendingNext2;

        await works.rpc.access.approve(mod.id, "works.artifacts.list");
        const restricted = await works.rpc.access.restrict(mod.id, {
          capability: "works.artifacts.read",
          kind: "deny",
          reason: "Temporary read freeze",
        });
        await expect(
          client.call("read", { artifactId: doc.id }),
          "read blocked by deny restriction"
        ).rejects.toMatchObject({ code: "unauthorized" });

        const restrictionId = restricted.restrictions[0]?.id;
        if (!restrictionId) {
          throw new Error("Expected restriction id");
        }
        await works.rpc.access.liftRestriction(mod.id, restrictionId);
        const afterLift = await client.call<ReadChunkResponse>("read", {
          artifactId: doc.id,
        });
        expect(
          Buffer.from(afterLift.data, "base64").toString("utf8"),
          "read succeeds once restriction lifted"
        ).toBe("initial");

        await session.return();
      } finally {
        await works.close();
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );
});

describe("artifact allow-once grants", () => {
  describe("Gateway works.artifacts.* Allow-once grants", () => {
    it("admits works.artifacts.create, works.artifacts.save, and works.editors.binding with single Allow-once grants and denies second invocations", async () => {
      const dir = await tempDir("works-artifact-once-");
      const { bindings, env, startApp, userArtifacts } =
        await createBoundArtifactHarness(dir);

      try {
        const { client, installationId, session } = await startApp(
          "One-Use Artifact App",
          ["works.editors.binding", "works.artifacts.read"]
        );
        const principal = moduleInstallationPrincipal(installationId);

        const createPending = await env.modules.authorization.request({
          holder: { kind: "exact", principal },
          reason: "Create one companion document",
          requestedBy: principal,
          scope: moduleCapabilityScope({
            capability: ARTIFACT_CAPABILITIES.create,
            constraintsDigest: createPolicy.resolve({
              maxBytes: 1024,
              mimeTypes: [
                "text/markdown",
                "application/vnd.foundry.workbook+json",
              ],
            }).digest,
            version: 1,
          }),
        });
        await env.modules.authorization.approve(createPending.id, {
          approver: MODULE_HOST_PRINCIPAL,
          rootAuthority: true,
          usesRemaining: 1,
        });

        const created = await client.call<CreatedArtifactResponse>("create", {
          content: "# Created once",
          mime: "text/markdown",
          name: "Once Note",
          path: "once.md",
          request: "once-create-1",
        });
        expect(created.retried, "first once-approved create succeeds").toBe(
          false
        );
        expect(created.binding, "write binding opened on create").toBeTruthy();

        await expect(
          client.call("create", {
            content: "# Second create",
            mime: "text/markdown",
            name: "Twice Note",
            path: "twice.md",
            request: "once-create-2",
          }),
          "second independent create is denied after Allow-once grant is exhausted"
        ).rejects.toMatchObject({ code: "unauthorized" });

        const savePending = await env.modules.authorization.request({
          holder: { kind: "exact", principal },
          reason: "Save one edit",
          requestedBy: principal,
          scope: moduleCapabilityScope({
            capability: ARTIFACT_CAPABILITIES.save,
            constraintsDigest: bindingOnly(ARTIFACT_CAPABILITIES.save).resolve(
              null
            ).digest,
            version: 1,
          }),
        });
        await env.modules.authorization.approve(savePending.id, {
          approver: MODULE_HOST_PRINCIPAL,
          rootAuthority: true,
          usesRemaining: 1,
        });

        const saved = await client.call<{
          readonly digest: string;
          readonly kind: string;
        }>("save", {
          binding: created.binding,
          expectedDigest: created.digest,
          request: "once-save-1",
          text: "# Updated once",
        });
        expect(saved.kind, "first once-approved save succeeds").toBe("saved");

        const persisted = await userArtifacts.readFile(
          created.contentId,
          "once.md"
        );
        expect(
          new TextDecoder().decode(persisted?.blob),
          "saved text written to artifact"
        ).toBe("# Updated once");

        await expect(
          client.call("save", {
            binding: created.binding,
            expectedDigest: saved.digest,
            request: "once-save-2",
            text: "# Updated twice",
          }),
          "second independent save is denied after Allow-once grant is exhausted"
        ).rejects.toMatchObject({ code: "unauthorized" });

        const bindingApp = await startApp("One-Use Binding App", []);
        const bindingPrincipal = moduleInstallationPrincipal(
          bindingApp.installationId
        );
        const opened = bindings.open(
          {
            artifactId: created.artifactId,
            contentId: created.contentId,
            entry: "once.md",
            mode: "write",
          },
          {
            contentId: bindingApp.runtime.contentId,
            generation: bindingApp.runtime.generation,
            installationId: bindingApp.installationId,
            moduleId: moduleIdSchema.parse(bindingApp.mod.id),
            runtimeInstanceId: bindingApp.runtime.runtimeInstanceId,
          }
        );
        const bindingPending = await env.modules.authorization.request({
          holder: { kind: "exact", principal: bindingPrincipal },
          reason: "Inspect bound document once",
          requestedBy: bindingPrincipal,
          scope: moduleCapabilityScope({
            capability: ARTIFACT_CAPABILITIES.binding,
            constraintsDigest: bindingOnly(
              ARTIFACT_CAPABILITIES.binding
            ).resolve(null).digest,
            version: 1,
          }),
        });
        await env.modules.authorization.approve(bindingPending.id, {
          approver: MODULE_HOST_PRINCIPAL,
          rootAuthority: true,
          usesRemaining: 1,
        });

        const inspected = await bindingApp.client.call<{
          readonly artifactId: string;
        }>("binding", { binding: opened.id });
        expect(
          inspected.artifactId,
          "first once-approved binding inspect succeeds via shared invocation claimId"
        ).toBe(created.artifactId);

        await expect(
          bindingApp.client.call("binding", { binding: opened.id }),
          "second binding inspect is denied after Allow-once grant is spent"
        ).rejects.toMatchObject({ code: "unauthorized" });

        await bindingApp.session.return();
        await session.return();
      } finally {
        await env.sessions.shutdown();
      }
    });

    it("denies Module gateway reads and bindings for file-backed entries outside allowedFileRoots", async () => {
      const dir = await tempDir("works-artifact-caps-confinement-");
      const allowedRoot = path.join(dir, "workspace");
      const outsideRoot = path.join(dir, "outside");
      await mkdir(allowedRoot, { recursive: true });
      await mkdir(outsideRoot, { recursive: true });
      const insideFile = path.join(allowedRoot, "allowed.md");
      const outsideFile = path.join(outsideRoot, "secret.md");
      await writeFile(insideFile, "# Allowed\n");
      await writeFile(outsideFile, "# Secret\n");

      const rawSubstrate = new Artifacts({
        fileReader: nodeFileReader(),
        store: new MemoryArtifactStore(),
      });
      const allowedDoc = await rawSubstrate.create({
        entries: { "allowed.md": { file: insideFile, mime: "text/markdown" } },
        name: "Allowed File",
        type: "text/markdown",
      });
      const outsideDoc = await rawSubstrate.create({
        entries: { "secret.md": { file: outsideFile, mime: "text/markdown" } },
        name: "Outside File",
        type: "text/markdown",
      });
      const etcPasswdDoc = await rawSubstrate.create({
        entries: {
          "passwd.md": {
            bytes: 16,
            digest: "0".repeat(64),
            file: "/etc/passwd",
            mime: "text/markdown",
          },
        },
        name: "System File",
        type: "text/markdown",
      });

      const { bindings, env, startApp } = await createBoundArtifactHarness(
        dir,
        {
          allowedFileRoots: [allowedRoot],
          artifacts: rawSubstrate,
        }
      );
      try {
        const { client, installationId, mod, runtime, session } =
          await startApp("Reader App", [
            ARTIFACT_CAPABILITIES.binding,
            ARTIFACT_CAPABILITIES.list,
            ARTIFACT_CAPABILITIES.read,
          ]);

        const okChunk = await client.call<ReadChunkResponse>("read", {
          artifactId: allowedDoc.id,
        });
        expect(
          Buffer.from(okChunk.data, "base64").toString("utf8"),
          "confined file inside allowedFileRoots reads back through gateway"
        ).toBe("# Allowed\n");

        await expect(
          client.call("read", { artifactId: outsideDoc.id }),
          "gateway denies scoped read of file outside allowedFileRoots"
        ).rejects.toMatchObject({ code: "unauthorized" });

        await expect(
          client.call("read", { artifactId: etcPasswdDoc.id }),
          "gateway denies scoped read of /etc/passwd"
        ).rejects.toMatchObject({ code: "unauthorized" });

        const boundOutside = bindings.open(
          {
            artifactId: outsideDoc.id,
            contentId: outsideDoc.contentId as never,
            entry: "secret.md",
            mode: "write",
          },
          {
            contentId: runtime.contentId,
            generation: runtime.generation,
            installationId,
            moduleId: moduleIdSchema.parse(mod.id),
            runtimeInstanceId: runtime.runtimeInstanceId,
          }
        );
        await expect(
          client.call("read", { binding: boundOutside.id }),
          "gateway denies bound read of file outside allowedFileRoots"
        ).rejects.toMatchObject({ code: "unauthorized" });

        await session.return();
      } finally {
        await env.sessions.shutdown();
      }
    });

    it(
      "forwards allowedFileRoots through composeWorks to both artifact storage and Module gateway",
      async () => {
        const dir = await tempDir("works-compose-allowed-roots-");
        const allowedDir = path.join(dir, "allowed");
        const outsideDir = path.join(dir, "outside");
        await mkdir(allowedDir, { recursive: true });
        await mkdir(outsideDir, { recursive: true });
        const allowedFile = path.join(allowedDir, "report.md");
        const outsideFile = path.join(outsideDir, "secret.md");
        await writeFile(allowedFile, "# Allowed Report\n");
        await writeFile(outsideFile, "# Secret Note\n");

        const authority = await openWorksAuthorization(
          path.join(dir, "authorization.sqlite")
        );
        onTestFinished(() => authority.close());

        const composed = await composeTestWorks(dir, {
          allowedFileRoots: [allowedDir],
          authority,
        });
        const { works } = composed;
        try {
          const rawArtifacts = new Artifacts({
            fileReader: nodeFileReader(),
            store: new SqliteArtifactStore({
              database: authority.database,
              scope: "works-artifacts",
            }),
          });
          const allowedDoc = await rawArtifacts.create({
            entries: {
              "report.md": { file: allowedFile, mime: "text/markdown" },
            },
            name: "Allowed Report",
            type: "text/markdown",
          });
          const outsideDoc = await rawArtifacts.create({
            entries: {
              "secret.md": { file: outsideFile, mime: "text/markdown" },
            },
            name: "Outside Secret",
            type: "text/markdown",
          });

          const { client, mod, session } = await startComposedArtifactModule(
            composed,
            "Confined Reader",
            { runtimeInstanceId: "runtime-confined" }
          );
          for (const capability of ARTIFACT_CAPABILITY_NAMES) {
            await works.rpc.access.approve(mod.id, capability);
          }

          const chunk = await client.call<ReadChunkResponse>("read", {
            artifactId: allowedDoc.id,
          });
          expect(
            Buffer.from(chunk.data, "base64").toString("utf8"),
            "Module reads file-backed artifact inside allowedFileRoots"
          ).toBe("# Allowed Report\n");

          await expect(
            client.call("read", { artifactId: outsideDoc.id }),
            "Module is denied file-backed artifact outside allowedFileRoots"
          ).rejects.toMatchObject({ code: "unauthorized" });

          await session.return();
        } finally {
          await works.close();
        }
      },
      COMPOSED_WORKS_TIMEOUT_MS
    );
  });
});
