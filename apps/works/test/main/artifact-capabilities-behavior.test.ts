import path from "node:path";
import { type ArtifactId, Artifacts, type ContentId } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { toTimestamp } from "@foundry/lib/time";
import {
  MODULE_HOST_PRINCIPAL,
  ModuleSettingsError,
  moduleCapabilityScope,
  moduleInstallationPrincipal,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import type { ModuleRuntimeIdentity } from "@foundry/modules/gateway";
import { describe, expect, it, vi } from "vitest";
import {
  ARTIFACT_CAPABILITIES,
  bindingOnly,
  createPolicy,
} from "~/main/artifacts/gateway/contract";
import { MemoryArtifactReceiptStore } from "~/main/artifacts/gateway/receipts";
import { WorksArtifacts } from "~/main/artifacts/service";
import { openWorksArtifacts } from "~/main/artifacts/store";
import { openWorksAuthorization } from "~/main/authorization";
import { ExecutionRetention } from "~/main/execution/retention";
import { moduleInstallationId } from "~/main/modules/runtime/installation";
import { artifactSaves } from "~/shared/audit";
import { WORKS_TASKS } from "~/shared/execution";
import { OBSERVATION } from "~/shared/observations";
import {
  type CreatedArtifactResponse,
  createArtifactClient,
  createBoundArtifactHarness,
  startComposedArtifactModule,
  tempDir,
  toAuditRuns,
} from "../helpers/artifact-capabilities";
import { COMPOSED_WORKS_TIMEOUT_MS, composeTestWorks } from "../helpers/works";

describe("Gateway works.artifacts.* durability and revocation races", () => {
  it("blocks mid-flight save, read, create binding open, and watch operations when a binding or grant is revoked", async () => {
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

      // Regression (#6): revoking works.artifacts.create mid-flight must not open a write binding
      // on either a fresh create or a receipt replay.
      const openBindingSpy = vi.spyOn(bindings, "open");
      const originalCreate = userArtifacts.create.bind(userArtifacts);
      const createEntered = Promise.withResolvers<void>();
      const createGate = Promise.withResolvers<void>();
      const createSpy = vi
        .spyOn(userArtifacts, "create")
        .mockImplementationOnce(async (input) => {
          const result = await originalCreate(input);
          createEntered.resolve();
          await createGate.promise;
          return result;
        });

      const revokedFreshCreate = client
        .call("create", {
          content: "revoked-before-binding",
          mime: "text/markdown",
          name: "Revoked Create",
          path: "revoked.md",
          request: "midflight-create-revoke",
        })
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ error, ok: false as const })
        );
      await createEntered.promise;
      await env.access.revoke(mod.id, "works.artifacts.create");
      createGate.resolve();
      const freshOutcome = await revokedFreshCreate;
      expect(
        freshOutcome.ok,
        "fresh create rejects when create grant revoked before opening binding"
      ).toBe(false);
      expect(
        freshOutcome.ok ? null : freshOutcome.error,
        "fresh create rejection code on grant revocation"
      ).toMatchObject({ code: "unauthorized" });
      await Promise.resolve();
      expect(
        openBindingSpy,
        "fresh create never opens write binding after grant revocation"
      ).not.toHaveBeenCalled();
      createSpy.mockRestore();

      await env.access.approve(mod.id, "works.artifacts.create");
      const replayEntered = Promise.withResolvers<void>();
      const replayGate = Promise.withResolvers<void>();
      const replayGetSpy = vi
        .spyOn(userArtifacts, "get")
        .mockImplementationOnce(async (id) => {
          replayEntered.resolve();
          await replayGate.promise;
          return await originalGet(id);
        });

      const revokedReplayCreate = client
        .call("create", {
          content: "original-body",
          mime: "text/markdown",
          name: "Race Target",
          path: "race.md",
          request: "midflight-create",
        })
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ error, ok: false as const })
        );
      await replayEntered.promise;
      await env.access.revoke(mod.id, "works.artifacts.create");
      replayGate.resolve();
      const replayOutcome = await revokedReplayCreate;
      expect(
        replayOutcome.ok,
        "receipt replay rejects when create grant revoked before opening binding"
      ).toBe(false);
      expect(
        replayOutcome.ok ? null : replayOutcome.error,
        "receipt replay rejection code on grant revocation"
      ).toMatchObject({ code: "unauthorized" });
      await Promise.resolve();
      expect(
        openBindingSpy,
        "receipt replay never opens write binding after grant revocation"
      ).not.toHaveBeenCalled();
      replayGetSpy.mockRestore();
      openBindingSpy.mockRestore();

      await session.return();
    } finally {
      await env.sessions.shutdown();
    }
  });

  it(
    "preserves idempotency across deterministic concurrency, audit outages, retry reconciliation, compaction, and startup recovery",
    async () => {
      const dir = await tempDir("works-artifact-retries-");
      const authority1 = await openWorksAuthorization(
        path.join(dir, "authorization.sqlite")
      );
      const artifactSubstrate1 = await openWorksArtifacts({
        blobDirectory: path.join(dir, "artifacts", "blobs"),
        database: authority1.database,
      });
      const logs: string[] = [];
      let failFileObservations = false;
      const composed1 = await composeTestWorks(dir, {
        artifacts: artifactSubstrate1,
        authority: authority1,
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
        print: (line) => {
          logs.push(line);
        },
      });

      let modId = "";
      let versionContentId: ContentId;
      let createdId: ArtifactId;
      let createdContentId: ContentId;
      let createdDigest = "";
      let savedDigest = "";
      let startupRecoveryArtifactId: ArtifactId;
      let startupRecoveryDigest = "";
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

        // Deterministic concurrency barrier for 5 identical creates (#2)
        const originalLimits =
          composed1.works.rpc.moduleSettings.artifactLimits.bind(
            composed1.works.rpc.moduleSettings
          );
        const createBarrier = Promise.withResolvers<void>();
        let createArrivals = 0;
        const limitsSpy = vi
          .spyOn(composed1.works.rpc.moduleSettings, "artifactLimits")
          .mockImplementation(async (id) => {
            const limits = await originalLimits(id);
            createArrivals += 1;
            if (createArrivals === 5) {
              createBarrier.resolve();
            }
            await createBarrier.promise;
            return limits;
          });
        const substrateCreateSpy = vi.spyOn(artifactSubstrate1, "create");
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
        limitsSpy.mockRestore();
        expect(
          substrateCreateSpy,
          "overlapping identical creates invoke substrate.create exactly once"
        ).toHaveBeenCalledTimes(1);
        substrateCreateSpy.mockRestore();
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

        // Deterministic barrier for 5 concurrent identical saves (#2)
        const originalGet = artifactSubstrate1.get.bind(artifactSubstrate1);
        const saveBarrier = Promise.withResolvers<void>();
        let saveArrivals = 0;
        const saveGetSpy = vi
          .spyOn(artifactSubstrate1, "get")
          .mockImplementation(async (id) => {
            const resolved = await originalGet(id);
            if (saveArrivals < 5) {
              saveArrivals += 1;
              if (saveArrivals === 5) {
                saveBarrier.resolve();
              }
              await saveBarrier.promise;
            }
            return resolved;
          });
        const identicalWriteSpy = vi.spyOn(artifactSubstrate1, "write");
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
        saveGetSpy.mockRestore();
        expect(
          identicalWriteSpy,
          "overlapping identical saves invoke substrate.write exactly once"
        ).toHaveBeenCalledTimes(1);
        identicalWriteSpy.mockRestore();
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

        // Deterministic barrier for two racing saves targeting the same artifact (#2)
        const raceBarrier = Promise.withResolvers<void>();
        let raceArrivals = 0;
        const raceGetSpy = vi
          .spyOn(artifactSubstrate1, "get")
          .mockImplementation(async (id) => {
            const resolved = await originalGet(id);
            if (raceArrivals < 2) {
              raceArrivals += 1;
              if (raceArrivals === 2) {
                raceBarrier.resolve();
              }
              await raceBarrier.promise;
            }
            return resolved;
          });
        const raceWriteSpy = vi.spyOn(artifactSubstrate1, "write");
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
        raceGetSpy.mockRestore();
        expect(
          raceWriteSpy,
          "racing saves only commit one substrate.write"
        ).toHaveBeenCalledTimes(1);
        raceWriteSpy.mockRestore();
        expect(
          racingSaves.filter((r) => r.kind === "saved"),
          "exactly one racing writer wins"
        ).toHaveLength(1);
        expect(
          racingSaves.filter((r) => r.kind === "conflict"),
          "exactly one racing writer gets conflict"
        ).toHaveLength(1);

        // Audit outage (#1, #4): errors are logged via print, receipts stay recovery-required during outage
        failFileObservations = true;
        const retryReconcileCreate = await client.call<CreatedArtifactResponse>(
          "create",
          {
            content: "Created for retry recovery",
            mime: "text/markdown",
            name: "Retry Reconcile Note",
            path: "retry-reconcile.md",
            request: "retry-reconcile-create",
          }
        );
        expect(
          retryReconcileCreate.evidence,
          "create surfaces recovery-required when observeResult fails"
        ).toBe("recovery-required");
        expect(
          logs.some((line) => line.includes("Simulated audit store outage")),
          "audit outage error is reported via print callback"
        ).toBe(true);
        expect(
          await client.call<CreatedArtifactResponse>("create", {
            content: "Created for retry recovery",
            mime: "text/markdown",
            name: "Retry Reconcile Note",
            path: "retry-reconcile.md",
            request: "retry-reconcile-create",
          }),
          "retried outage create preserves recovery-required while outage persists"
        ).toMatchObject({
          artifactId: retryReconcileCreate.artifactId,
          evidence: "recovery-required",
          retried: true,
        });

        expect(
          await client.call("save", {
            artifactId: retryReconcileCreate.artifactId,
            expectedDigest: retryReconcileCreate.digest,
            request: "retry-reconcile-save",
            text: "Saved for retry recovery",
          }),
          "save surfaces recovery-required when observeResult fails"
        ).toMatchObject({
          evidence: "recovery-required",
          kind: "saved",
          retried: false,
        });
        expect(
          await client.call("save", {
            artifactId: retryReconcileCreate.artifactId,
            expectedDigest: retryReconcileCreate.digest,
            request: "retry-reconcile-save",
            text: "Saved for retry recovery",
          }),
          "retried outage save preserves recovery-required while outage persists"
        ).toMatchObject({
          evidence: "recovery-required",
          kind: "saved",
          retried: true,
        });

        // Also create + save a pair left unrecorded until restart for startup recovery (#1)
        const startupCreate = await client.call<CreatedArtifactResponse>(
          "create",
          {
            content: "Created for startup recovery",
            mime: "text/markdown",
            name: "Startup Recovery Note",
            path: "startup-recovery.md",
            request: "outage-create-req",
          }
        );
        startupRecoveryArtifactId = startupCreate.artifactId;
        startupRecoveryDigest = startupCreate.digest;
        expect(
          await client.call("save", {
            artifactId: startupCreate.artifactId,
            expectedDigest: startupCreate.digest,
            request: "outage-save-req",
            text: "Saved for startup recovery",
          }),
          "startup-recovery save starts as recovery-required"
        ).toMatchObject({
          evidence: "recovery-required",
          kind: "saved",
          retried: false,
        });

        // Audit store recovers: retrying reconciles pending evidence to recorded (#1)
        failFileObservations = false;
        expect(
          await client.call<CreatedArtifactResponse>("create", {
            content: "Created for retry recovery",
            mime: "text/markdown",
            name: "Retry Reconcile Note",
            path: "retry-reconcile.md",
            request: "retry-reconcile-create",
          }),
          "retry reconciles unrecorded create evidence to recorded"
        ).toMatchObject({
          artifactId: retryReconcileCreate.artifactId,
          evidence: "recorded",
          retried: true,
        });
        expect(
          await client.call("save", {
            artifactId: retryReconcileCreate.artifactId,
            expectedDigest: retryReconcileCreate.digest,
            request: "retry-reconcile-save",
            text: "Saved for retry recovery",
          }),
          "retry reconciles unrecorded save evidence to recorded"
        ).toMatchObject({
          evidence: "recorded",
          kind: "saved",
          retried: true,
        });

        const reconciledSaves = artifactSaves(
          toAuditRuns(composed1.works.testing.execution.runs.list())
        ).filter((row) => row.artifactId === retryReconcileCreate.artifactId);
        expect(
          reconciledSaves.map((row) => row.action).sort(),
          "both create and save observations recorded on retry reconciliation"
        ).toEqual(["created", "saved"]);

        // ExecutionRetention compacts file mutation runs instead of pinning them permanently (#7)
        const retention = new ExecutionRetention({
          policy: () =>
            Promise.resolve({ maxTerminalEntries: 0, retentionDays: 365 }),
          runs: composed1.works.testing.execution.runs,
        });
        await retention.compact();
        const remainingFileRuns = composed1.works.testing.execution.runs
          .list()
          .filter(
            (run) =>
              run.name === WORKS_TASKS.fileCreate ||
              run.name === WORKS_TASKS.fileSave ||
              run.name === WORKS_TASKS.fileRecover
          );
        expect(
          remainingFileRuns,
          "ExecutionRetention compacts file mutation runs without pinning them as checkpoints"
        ).toHaveLength(0);

        await session.return();
      } finally {
        await composed1.works.close();
        authority1.close();
      }

      // Restart: composeWorks startup recovery reconciles remaining recovery-required receipts (#1)
      const composed2 = await composeTestWorks(dir);
      try {
        const recoveredOnStartup = artifactSaves(
          toAuditRuns(composed2.works.testing.execution.runs.list())
        ).filter((row) => row.artifactId === startupRecoveryArtifactId);
        expect(
          recoveredOnStartup.map((row) => row.action).sort(),
          "startup recovery recorded both pending create and save audit observations"
        ).toEqual(["created", "saved"]);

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
            content: "Created for startup recovery",
            mime: "text/markdown",
            name: "Startup Recovery Note",
            path: "startup-recovery.md",
            request: "outage-create-req",
          }),
          "startup-recovered create receipt now reports recorded on retry"
        ).toMatchObject({
          artifactId: startupRecoveryArtifactId,
          evidence: "recorded",
          retried: true,
        });
        expect(
          await client.call("save", {
            artifactId: startupRecoveryArtifactId,
            expectedDigest: startupRecoveryDigest,
            request: "outage-save-req",
            text: "Saved for startup recovery",
          }),
          "startup-recovered save receipt now reports recorded on retry"
        ).toMatchObject({
          evidence: "recorded",
          kind: "saved",
          retried: true,
        });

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
          "still only the 3 original artifacts after post-restart retries"
        ).toHaveLength(3);

        await session.return();
      } finally {
        await composed2.works.close();
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );

  it("defers success audit until receipt persistence and reconciles pending receipts after receipt-write failures", async () => {
    const dir = await tempDir("works-artifact-receipt-failure-");
    const innerReceipts = new MemoryArtifactReceiptStore();
    let failCommittedPut = false;
    const errors: { readonly cause?: unknown; readonly message: string }[] = [];
    const flakyReceipts: typeof innerReceipts = Object.assign(
      Object.create(Object.getPrototypeOf(innerReceipts)),
      {
        delete: innerReceipts.delete.bind(innerReceipts),
        get: innerReceipts.get.bind(innerReceipts),
        listUnreconciled: innerReceipts.listUnreconciled.bind(innerReceipts),
        async put(
          installationId: Parameters<typeof innerReceipts.put>[0],
          operation: Parameters<typeof innerReceipts.put>[1],
          request: Parameters<typeof innerReceipts.put>[2],
          receipt: Parameters<typeof innerReceipts.put>[3]
        ) {
          if (failCommittedPut && receipt.status !== "pending") {
            throw new Error("Simulated receipt store write failure");
          }
          await innerReceipts.put(installationId, operation, request, receipt);
        },
      }
    );

    const { env, execution, startApp, userArtifacts } =
      await createBoundArtifactHarness(dir, {
        onError: (message, cause) => {
          errors.push({ cause, message });
        },
        receipts: flakyReceipts,
      });

    try {
      const { client, session } = await startApp("Receipt Failure App");

      // Fail committed receipt persistence on create (#5, #8)
      failCommittedPut = true;
      const created = await client.call<CreatedArtifactResponse>("create", {
        content: "Receipt write failure create",
        mime: "text/markdown",
        name: "Receipt Failure Doc",
        path: "receipt-failure.md",
        request: "receipt-fail-create",
      });
      expect(
        created,
        "committed create is not misreported as failed when committed receipt write fails"
      ).toMatchObject({
        evidence: "recovery-required",
        retried: false,
      });
      expect(
        artifactSaves(toAuditRuns(execution.runs.list())).filter(
          (row) => row.artifactId === created.artifactId
        ),
        "success create audit does not fire before committed receipt is persisted"
      ).toHaveLength(0);
      expect(
        errors.some((entry) =>
          String(entry.cause).includes("Simulated receipt store write failure")
        ),
        "receipt write error is reported via onError"
      ).toBe(true);

      // Receipt store recovers: retrying create reconciles pending receipt without duplicating artifact
      failCommittedPut = false;
      const retriedCreate = await client.call<CreatedArtifactResponse>(
        "create",
        {
          content: "Receipt write failure create",
          mime: "text/markdown",
          name: "Receipt Failure Doc",
          path: "receipt-failure.md",
          request: "receipt-fail-create",
        }
      );
      expect(
        retriedCreate,
        "retried create reconciles from durable pending receipt and records audit"
      ).toMatchObject({
        artifactId: created.artifactId,
        contentId: created.contentId,
        digest: created.digest,
        evidence: "recorded",
        retried: true,
      });
      expect(
        (await userArtifacts.list()).items,
        "no duplicate artifact created on retry after receipt write failure"
      ).toHaveLength(1);
      expect(
        artifactSaves(toAuditRuns(execution.runs.list())).filter(
          (row) =>
            row.artifactId === created.artifactId && row.action === "created"
        ),
        "create audit observation recorded after reconciliation"
      ).toHaveLength(1);

      // Fail committed receipt persistence on save (#5, #8)
      failCommittedPut = true;
      const saved = await client.call<{
        digest: string;
        evidence: string;
        kind: string;
        retried: boolean;
      }>("save", {
        artifactId: created.artifactId,
        expectedDigest: created.digest,
        request: "receipt-fail-save",
        text: "Receipt write failure save body",
      });
      expect(
        saved,
        "committed save is not misreported as failed when committed receipt write fails"
      ).toMatchObject({
        evidence: "recovery-required",
        kind: "saved",
        retried: false,
      });
      expect(
        artifactSaves(toAuditRuns(execution.runs.list())).filter(
          (row) =>
            row.artifactId === created.artifactId && row.action === "saved"
        ),
        "success save audit does not fire before committed receipt is persisted"
      ).toHaveLength(0);

      // Receipt store recovers: retrying save reconciles from durable pending receipt without conflict
      failCommittedPut = false;
      const retriedSave = await client.call<{
        digest: string;
        evidence: string;
        kind: string;
        retried: boolean;
      }>("save", {
        artifactId: created.artifactId,
        expectedDigest: created.digest,
        request: "receipt-fail-save",
        text: "Receipt write failure save body",
      });
      expect(
        retriedSave,
        "retried save reconciles from durable pending receipt without conflict and records audit"
      ).toMatchObject({
        digest: saved.digest,
        evidence: "recorded",
        kind: "saved",
        retried: true,
      });
      expect(
        artifactSaves(toAuditRuns(execution.runs.list())).filter(
          (row) =>
            row.artifactId === created.artifactId && row.action === "saved"
        ),
        "save audit observation recorded after reconciliation"
      ).toHaveLength(1);

      await session.return();
    } finally {
      await env.sessions.shutdown();
    }
  });

  it("handles mixed-case MIME listing consistently, bounds multi-batch scans with cursor resumption, and preserves settings error cause", async () => {
    const dir = await tempDir("works-artifact-list-and-limits-");
    let tick = 1_700_000_000_000;
    const clockedArtifacts = new Artifacts({
      clock: () => {
        tick += 1000;
        return toTimestamp(tick);
      },
      store: new MemoryArtifactStore(),
    });
    let failSettings: ModuleSettingsError | null = null;
    const { env, startApp, userArtifacts } = await createBoundArtifactHarness(
      dir,
      {
        artifacts: clockedArtifacts,
        limits: () => {
          if (failSettings !== null) {
            return Promise.reject(failSettings);
          }
          return Promise.resolve({
            chunkBytes: 256 * 1024,
            maxFileBytes: 1024 * 1024,
            pageSize: 2,
          });
        },
      }
    );
    const service = new WorksArtifacts(userArtifacts);

    try {
      const singleTypeCaps = [
        {
          alias: "list",
          capability: "works.artifacts.list",
          constraints: { types: ["text/markdown"] },
          reason: "List Markdown files",
          required: false,
          version: 1,
        },
      ] as const;
      const multiTypeCaps = [
        {
          alias: "list",
          capability: "works.artifacts.list",
          constraints: { types: ["text/markdown", "text/plain"] },
          reason: "List Markdown and text files",
          required: false,
          version: 1,
        },
      ] as const;

      const singleApp = await startApp(
        "Single Type App",
        ["works.artifacts.list"],
        singleTypeCaps
      );
      const multiApp = await startApp(
        "Multi Type App",
        ["works.artifacts.list"],
        multiTypeCaps
      );

      // Create mixed-case artifacts directly in substrate AND via WorksArtifacts.create (#9)
      const mixedSubstrate = await userArtifacts.create({
        entries: { "upper.md": { bytes: "# Upper", mime: "Text/Markdown" } },
        metadata: { entry: "upper.md" },
        name: "Mixed Substrate",
        type: "Text/Markdown",
      });
      const mixedViaService = await service.create({
        mime: "Text/Markdown",
        name: "Mixed Service",
        text: "# Normalized",
      });
      expect(
        mixedViaService.type,
        "WorksArtifacts.create normalizes MIME type to lowercase"
      ).toBe("text/markdown");

      const singlePage = await singleApp.client.call<{
        items: { artifactId: string }[];
        next: string | null;
      }>("list", {});
      const multiPage = await multiApp.client.call<{
        items: { artifactId: string }[];
        next: string | null;
      }>("list", {});
      expect(
        singlePage.items.map((item) => item.artifactId),
        "single-type scope includes mixed-case stored MIME types"
      ).toEqual([mixedSubstrate.id, mixedViaService.id]);
      expect(
        multiPage.items.map((item) => item.artifactId),
        "multi-type scope matches single-type scope identically"
      ).toEqual([mixedSubstrate.id, mixedViaService.id]);

      // Populate many out-of-scope artifacts followed by a matching artifact to test bounded scan (#10)
      for (let index = 0; index < 30; index += 1) {
        await userArtifacts.create({
          entries: { "data.json": { bytes: "{}", mime: "application/json" } },
          metadata: { entry: "data.json" },
          name: `Noise ${String(index)}`,
          type: "application/json",
        });
      }
      const trailingMatch = await userArtifacts.create({
        entries: { "tail.txt": { bytes: "hello", mime: "text/plain" } },
        metadata: { entry: "tail.txt" },
        name: "Trailing Text",
        type: "TEXT/PLAIN",
      });

      const listSpy = vi.spyOn(userArtifacts, "list");
      const page1 = await multiApp.client.call<{
        items: { artifactId: string }[];
        next: string | null;
      }>("list", {});
      expect(
        page1.items.map((item) => item.artifactId),
        "first page returns the first 2 matching artifacts"
      ).toEqual([mixedSubstrate.id, mixedViaService.id]);
      expect(page1.next, "first page returns cursor").not.toBeNull();

      listSpy.mockClear();
      const page2 = await multiApp.client.call<{
        items: { artifactId: string }[];
        next: string | null;
      }>("list", { cursor: page1.next });
      expect(
        listSpy.mock.calls.length,
        "single list call caps substrate scan batches instead of walking unboundedly"
      ).toBeLessThanOrEqual(5);
      expect(
        page2.items,
        "partial bounded scan returns empty page while scanning out-of-scope rows"
      ).toEqual([]);
      expect(
        page2.next,
        "bounded scan returns continuation cursor from last scanned row"
      ).not.toBeNull();
      listSpy.mockRestore();

      const collected: string[] = page1.items.map((item) => item.artifactId);
      let cursor = page2.next;
      while (cursor !== null) {
        const nextPage = await multiApp.client.call<{
          items: { artifactId: string }[];
          next: string | null;
        }>("list", { cursor });
        collected.push(...nextPage.items.map((item) => item.artifactId));
        cursor = nextPage.next;
      }
      expect(
        collected,
        "resuming bounded scan cursors yields every matching artifact without duplicates or skips"
      ).toEqual([mixedSubstrate.id, mixedViaService.id, trailingMatch.id]);

      // Settings error cause preserved (#3)
      const rootCause = new ModuleSettingsError([
        { key: "explorer.pageSize", message: "Missing required setting" },
      ]);
      failSettings = rootCause;
      let caught: unknown;
      try {
        await singleApp.client.call("list", {});
      } catch (error) {
        caught = error;
      }
      expect(
        caught,
        "ModuleSettingsError translated to unauthorized"
      ).toMatchObject({
        code: "unauthorized",
      });
      expect(
        (caught as Error).cause,
        "ModuleSettingsError cause preserved on denied error"
      ).toBe(rootCause);
      failSettings = null;

      await singleApp.session.return();
      await multiApp.session.return();
    } finally {
      await env.sessions.shutdown();
    }
  });

  it("admits works.artifacts.create and works.artifacts.save through ModuleGatewayRuntimeDispatcher with a single Allow-once grant and denies a second invocation", async () => {
    const dir = await tempDir("works-artifact-once-");
    const { env, startApp, userArtifacts } =
      await createBoundArtifactHarness(dir);

    try {
      const { client, installationId, session } = await startApp(
        "One-Use Artifact App",
        ["works.editors.binding", "works.artifacts.read"]
      );
      const principal = moduleInstallationPrincipal(installationId);

      // Issue a one-use grant for works.artifacts.create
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

      // Issue a one-use grant for works.artifacts.save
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

      await session.return();
    } finally {
      await env.sessions.shutdown();
    }
  });
});
