import type { ArtifactId, ContentId } from "@foundry/artifacts";
import { runtimeInstanceIdSchema } from "@foundry/modules";
import type { ModuleRuntimeIdentity } from "@foundry/modules/gateway";
import { describe, expect, it, vi } from "vitest";
import { moduleInstallationId } from "~/main/modules/runtime/installation";
import { WORKS_TASKS } from "~/shared/execution";
import { OBSERVATION } from "~/shared/observations";
import {
  type CreatedArtifactResponse,
  createArtifactClient,
  createBoundArtifactHarness,
  startComposedArtifactModule,
  tempDir,
} from "../helpers/artifact-capabilities";
import { COMPOSED_WORKS_TIMEOUT_MS, composeTestWorks } from "../helpers/works";

describe("Gateway works.artifacts.* durability and revocation races", () => {
  it("blocks mid-flight save, read, and watch operations when a binding or grant is revoked", async () => {
    const dir = await tempDir("works-artifact-midflight-revoke-");
    const { bindings, env, startApp, userArtifacts } =
      await createBoundArtifactHarness(dir);

    try {
      const { client, installationId, mod, session } =
        await startApp("Midflight App");
      const created = await client.call<CreatedArtifactResponse>("create", {
        content: "original-body",
        mime: "text/markdown",
        name: "Race Target",
        path: "race.md",
        request: "midflight-create",
      });
      if (!created.binding) {
        throw new Error("Expected write binding");
      }

      const boundWatch = await client.stream("watch", {
        binding: created.binding,
      });
      expect(
        (await boundWatch.next()).value?.kind,
        "bound watch snapshot"
      ).toBe("snapshot");
      const pendingBoundWatch = expect(
        boundWatch.next(),
        "bound watch aborts when binding closes"
      ).rejects.toMatchObject({ code: "unauthorized" });

      const saveGate = Promise.withResolvers<void>();
      const saveEntered = Promise.withResolvers<void>();
      const originalGet = userArtifacts.get.bind(userArtifacts);
      let getCall = 0;
      const getSpy = vi
        .spyOn(userArtifacts, "get")
        .mockImplementation(async (id) => {
          getCall += 1;
          if (getCall === 2) {
            saveEntered.resolve();
            await saveGate.promise;
          }
          return await originalGet(id);
        });
      const writeSpy = vi.spyOn(userArtifacts, "write");

      const midflightSaveCheck = expect(
        client.call("save", {
          binding: created.binding,
          expectedDigest: created.digest,
          request: "midflight-binding-save",
          text: "must-not-write",
        }),
        "save aborted when binding closed mid-flight"
      ).rejects.toMatchObject({ code: "unauthorized" });
      await saveEntered.promise;
      bindings.invalidate(installationId);
      saveGate.resolve();
      await midflightSaveCheck;
      await pendingBoundWatch;
      expect(
        writeSpy,
        "artifacts.write never called after binding closed mid-save"
      ).not.toHaveBeenCalled();
      getSpy.mockRestore();
      writeSpy.mockRestore();

      const afterBindingRevoke = await userArtifacts.readFile(
        created.contentId,
        "race.md"
      );
      expect(
        new TextDecoder().decode(afterBindingRevoke?.blob),
        "file unchanged after mid-save binding revocation"
      ).toBe("original-body");

      const grantSaveGate = Promise.withResolvers<void>();
      const grantSaveEntered = Promise.withResolvers<void>();
      let scopedGetCall = 0;
      const scopedGetSpy = vi
        .spyOn(userArtifacts, "get")
        .mockImplementation(async (id) => {
          scopedGetCall += 1;
          if (scopedGetCall === 2) {
            grantSaveEntered.resolve();
            await grantSaveGate.promise;
          }
          return await originalGet(id);
        });
      const scopedWriteSpy = vi.spyOn(userArtifacts, "write");

      const scopedSaveCheck = expect(
        client.call("save", {
          artifactId: created.artifactId,
          expectedDigest: created.digest,
          request: "midflight-grant-save",
          text: "must-not-write-scoped",
        }),
        "scoped save aborted when list scope revoked mid-flight"
      ).rejects.toMatchObject({ code: "unauthorized" });
      await grantSaveEntered.promise;
      await env.access.revoke(mod.id, "works.artifacts.list");
      grantSaveGate.resolve();
      await scopedSaveCheck;
      expect(
        scopedWriteSpy,
        "artifacts.write never called after list scope revoked mid-save"
      ).not.toHaveBeenCalled();
      scopedGetSpy.mockRestore();
      scopedWriteSpy.mockRestore();

      await env.access.approve(mod.id, "works.artifacts.list");
      const chunkGate = Promise.withResolvers<void>();
      const chunkStarted = Promise.withResolvers<void>();
      const originalRange = userArtifacts.readFileRange.bind(userArtifacts);
      const rangeSpy = vi
        .spyOn(userArtifacts, "readFileRange")
        .mockImplementationOnce(async (contentId, entryPath, range) => {
          const resolved = await originalRange(contentId, entryPath, range);
          if (resolved === null) {
            return null;
          }
          const originalBody = resolved.body;
          return {
            ...resolved,
            body: (async function* () {
              chunkStarted.resolve();
              await chunkGate.promise;
              for await (const chunk of originalBody) {
                yield chunk;
              }
            })(),
          };
        });

      const midflightReadCheck = expect(
        client.call("read", { artifactId: created.artifactId }),
        "scoped read rejects when list grant revoked during chunk collection"
      ).rejects.toMatchObject({ code: "unauthorized" });
      await chunkStarted.promise;
      await env.access.revoke(mod.id, "works.artifacts.list");
      chunkGate.resolve();
      await midflightReadCheck;
      rangeSpy.mockRestore();

      await session.return();
    } finally {
      await env.sessions.shutdown();
    }
  });

  it(
    "preserves idempotency across concurrency, audit compaction, restart, and observeResult failures",
    async () => {
      const dir = await tempDir("works-artifact-retries-");
      let failFileObservations = false;
      const composed1 = await composeTestWorks(dir, {
        executionStore: (inner) => ({
          close: () => inner.close(),
          gaps: () => inner.gaps(),
          get: (id) => inner.get(id),
          list: () => inner.list(),
          observe: (id, observation, updatedAt) => {
            if (
              failFileObservations &&
              observation.kind === "result" &&
              (observation.type === OBSERVATION.create ||
                observation.type === OBSERVATION.save)
            ) {
              return Promise.reject(new Error("Simulated audit store outage"));
            }
            return inner.observe(id, observation, updatedAt);
          },
          progress: (id, progress, updatedAt) =>
            inner.progress(id, progress, updatedAt),
          remove: (ids, removals, updatedAt) =>
            inner.remove(ids, removals, updatedAt),
        }),
      });

      let modId = "";
      let versionContentId: ContentId;
      let createdId: ArtifactId;
      let createdContentId: ContentId;
      let createdDigest = "";
      let savedDigest = "";
      try {
        const { client, mod, session, version } =
          await startComposedArtifactModule(composed1, "Retry App", {
            approve: [
              "works.artifacts.create",
              "works.artifacts.list",
              "works.artifacts.read",
              "works.artifacts.save",
            ],
            runtimeInstanceId: "runtime-retry-1",
          });
        modId = mod.id;
        versionContentId = version.contentId;

        const createResults = await Promise.all(
          Array.from({ length: 5 }, () =>
            client.call<CreatedArtifactResponse>("create", {
              content: "Initial body",
              mime: "text/markdown",
              name: "Idempotent Note",
              path: "idempotent.md",
              request: "concurrent-create-req",
            })
          )
        );
        expect(
          new Set(createResults.map((r) => r.artifactId)).size,
          "only one artifact created"
        ).toBe(1);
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
        createdId = created.artifactId;
        createdContentId = created.contentId;
        createdDigest = created.digest;

        await expect(
          client.call("create", {
            content: "Different body",
            mime: "text/markdown",
            name: "Idempotent Note",
            path: "idempotent.md",
            request: "concurrent-create-req",
          }),
          "reused create request with different content rejected"
        ).rejects.toMatchObject({ code: "invalid-input" });

        const saveResults = await Promise.all(
          Array.from({ length: 5 }, () =>
            client.call<{
              digest?: string;
              evidence?: string;
              kind: string;
              retried?: boolean;
            }>("save", {
              artifactId: created.artifactId,
              expectedContentId: created.contentId,
              expectedDigest: created.digest,
              request: "concurrent-save-req",
              text: "Updated once",
            })
          )
        );
        expect(
          saveResults.every((r) => r.kind === "saved"),
          "all concurrent identical saves report saved"
        ).toBe(true);
        expect(
          saveResults.filter((r) => r.retried === false),
          "exactly one committed save"
        ).toHaveLength(1);
        expect(
          saveResults.filter((r) => r.retried === true),
          "four retried saves"
        ).toHaveLength(4);
        savedDigest = saveResults[0]?.digest ?? "";

        expect(
          await client.call<{ kind: string }>("save", {
            artifactId: created.artifactId,
            expectedContentId: created.contentId,
            expectedDigest: created.digest,
            request: "concurrent-save-req",
            text: "Tampered body",
          }),
          "reused save request with different text refused"
        ).toMatchObject({ kind: "refused" });

        const racingSaves = await Promise.all([
          client.call<{ kind: string }>("save", {
            artifactId: created.artifactId,
            expectedDigest: savedDigest,
            request: "race-save-a",
            text: "Writer A",
          }),
          client.call<{ kind: string }>("save", {
            artifactId: created.artifactId,
            expectedDigest: savedDigest,
            request: "race-save-b",
            text: "Writer B",
          }),
        ]);
        expect(
          racingSaves.filter((r) => r.kind === "saved"),
          "exactly one racing writer wins"
        ).toHaveLength(1);
        expect(
          racingSaves.filter((r) => r.kind === "conflict"),
          "exactly one racing writer gets conflict"
        ).toHaveLength(1);

        failFileObservations = true;
        const unrecordedCreate = await client.call<CreatedArtifactResponse>(
          "create",
          {
            content: "Created during outage",
            mime: "text/markdown",
            name: "Outage Note",
            path: "outage.md",
            request: "outage-create-req",
          }
        );
        expect(
          unrecordedCreate.evidence,
          "create surfaces recovery-required when observeResult fails"
        ).toBe("recovery-required");
        expect(
          await client.call<CreatedArtifactResponse>("create", {
            content: "Created during outage",
            mime: "text/markdown",
            name: "Outage Note",
            path: "outage.md",
            request: "outage-create-req",
          }),
          "retried outage create preserves recovery-required without duplicating artifact"
        ).toMatchObject({
          artifactId: unrecordedCreate.artifactId,
          evidence: "recovery-required",
          retried: true,
        });

        expect(
          await client.call("save", {
            artifactId: unrecordedCreate.artifactId,
            expectedDigest: unrecordedCreate.digest,
            request: "outage-save-req",
            text: "Saved during outage",
          }),
          "save surfaces recovery-required when observeResult fails"
        ).toMatchObject({
          evidence: "recovery-required",
          kind: "saved",
          retried: false,
        });
        expect(
          await client.call("save", {
            artifactId: unrecordedCreate.artifactId,
            expectedDigest: unrecordedCreate.digest,
            request: "outage-save-req",
            text: "Saved during outage",
          }),
          "retried outage save preserves recovery-required without conflict"
        ).toMatchObject({
          evidence: "recovery-required",
          kind: "saved",
          retried: true,
        });
        failFileObservations = false;

        const settledFileRunIds = composed1.works.testing.execution.runs
          .list()
          .filter(
            (run) =>
              run.name === WORKS_TASKS.fileCreate ||
              run.name === WORKS_TASKS.fileSave
          )
          .map((run) => run.id);
        await composed1.works.testing.execution.runs.prune(
          settledFileRunIds,
          () => `module:${mod.id}`
        );
        expect(
          composed1.works.testing.execution.runs
            .list()
            .filter(
              (run) =>
                run.name === WORKS_TASKS.fileCreate ||
                run.name === WORKS_TASKS.fileSave
            ),
          "all file mutation audit runs compacted"
        ).toHaveLength(0);

        await session.return();
      } finally {
        await composed1.works.close();
      }

      const composed2 = await composeTestWorks(dir);
      try {
        const session = composed2.works.rpc.sessions.watch(
          modId,
          versionContentId
        );
        await session.next();
        const installationId = moduleInstallationId(modId);
        const context =
          await composed2.programs.modules.getGatewayContext(installationId);
        if (!context) {
          throw new Error("Expected gateway context after restart");
        }
        const runtime: ModuleRuntimeIdentity = {
          contentId: versionContentId,
          generation: context.installation.generation,
          installationId,
          runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-retry-2"),
        };
        const client = createArtifactClient(
          composed2.programs.invocations,
          runtime
        );

        expect(
          await client.call("create", {
            content: "Initial body",
            mime: "text/markdown",
            name: "Idempotent Note",
            path: "idempotent.md",
            request: "concurrent-create-req",
          }),
          "create receipt survives audit compaction and restart without duplicating artifact"
        ).toMatchObject({
          artifactId: createdId,
          contentId: createdContentId,
          digest: createdDigest,
          retried: true,
        });

        expect(
          await client.call("save", {
            artifactId: createdId,
            expectedContentId: createdContentId,
            expectedDigest: createdDigest,
            request: "concurrent-save-req",
            text: "Updated once",
          }),
          "save receipt survives audit compaction and restart without conflict"
        ).toMatchObject({
          digest: savedDigest,
          evidence: "recorded",
          kind: "saved",
          retried: true,
        });

        expect(
          (await composed2.works.rpc.artifacts.list()).items,
          "still only the 2 original artifacts after post-restart retries"
        ).toHaveLength(2);

        await session.return();
      } finally {
        await composed2.works.close();
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );
});
