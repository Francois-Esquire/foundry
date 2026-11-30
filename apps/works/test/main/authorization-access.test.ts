import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  MODULE_CAPABILITY_ACTION,
  ModuleAccessError,
  moduleInstallationPrincipal,
  resolveCapabilityDigest,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { router } from "~/main/api";
import { executionCapabilities } from "~/main/execution/capabilities";
import { ModuleWorkflows } from "~/main/execution/module-workflows";
import { WorkflowRegistry } from "~/main/execution/workflows";
import { authorizeRuntimePermit } from "~/main/gateway/authority";
import {
  defineStream,
  defineUnary,
  denied,
  fields,
  noConstraints,
  object,
  portable,
  required,
  text,
} from "~/main/gateway/provider-kit";
import { ModuleAccess, networkAccess } from "~/main/modules/access";
import { moduleInstallationId } from "~/main/modules/runtime/installation";
import { startTestExecution } from "../helpers/execution";
import { openFakeVault } from "../helpers/fake-api";
import { inlineExecution } from "../helpers/inline-execution";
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

describe("Unified @foundry/authorization lifecycle", () => {
  it("approves grants, authorizes runtime permits, aborts live permits on revoke, and enforces restrictions", async () => {
    const root = await tempDir("works-authz-");

    const echoCap = defineUnary({
      capability: "works.test.echo",
      documentation: "Echoes a message.",
      input: fields({ message: required(z.string(), text("Message")) }),
      async invoke(input, ctx) {
        return { echoed: `${ctx.principal.moduleId}:${input.message}` };
      },
      output: object({ echoed: text("Echoed") }, ["echoed"]),
      policy: noConstraints(
        "works.test.echo",
        "own",
        "works.test.echo takes no constraints"
      ),
    });

    const watchCap = defineStream({
      capability: "works.test.watch",
      documentation: "Holds an open stream until permit revocation.",
      event: object({ tick: portable({ type: "number" }) }, ["tick"]),
      input: fields({}),
      async *invoke(_input, ctx) {
        yield { tick: 1 };
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) {
            resolve();
            return;
          }
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      policy: noConstraints(
        "works.test.watch",
        "own",
        "works.test.watch takes no constraints"
      ),
    });

    const host = installedProcess(
      new MemoryArtifactStore(),
      inlineExecution,
      root,
      [echoCap, watchCap]
    );
    const created = await host.library.create("Authz test");
    const version = await host.release(created.id, "0.1.0", {
      capabilities: [
        {
          alias: "echo",
          capability: "works.test.echo",
          reason: "Echo messages",
          version: 1,
        },
        {
          alias: "watch",
          capability: "works.test.watch",
          reason: "Watch updates",
          version: 1,
        },
      ],
    });

    const initial = await host.access.get(created.id);
    expect(initial.requests).toHaveLength(2);
    expect(initial.requests.every((request) => !request.approved)).toBe(true);

    const open = host.sessions.watch(created.id, version.contentId);
    const ready = await open.next();
    expect(ready.done).toBe(false);

    const installationId = moduleInstallationId(created.id);
    const gwContext = await host.modules.getGatewayContext(installationId);
    if (!gwContext) {
      throw new Error("Expected live gateway context once session started");
    }
    const principal = {
      contentId: version.contentId,
      generation: gwContext.installation.generation,
      installationId,
      moduleId: version.moduleId,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-1"),
    };
    if (!(echoCap.provider && watchCap.provider)) {
      throw new Error("Expected test providers");
    }
    const echoDigest = await resolveCapabilityDigest(
      echoCap.provider,
      principal,
      null
    );
    const watchDigest = await resolveCapabilityDigest(
      watchCap.provider,
      principal,
      null
    );

    await expect(
      authorizeRuntimePermit(
        host.modules,
        principal,
        { capability: "works.test.echo", digest: echoDigest },
        "inv-before"
      )
    ).rejects.toMatchObject({ code: "unauthorized" });

    const afterEcho = await host.access.approve(created.id, "works.test.echo");
    expect(
      afterEcho.requests.find(
        (request) => request.capability === "works.test.echo"
      )?.approved
    ).toBe(true);

    const { permit } = await authorizeRuntimePermit(
      host.modules,
      principal,
      { capability: "works.test.echo", digest: echoDigest },
      "inv-echo-1"
    );
    expect(permit.signal.aborted).toBe(false);

    await host.access.approve(created.id, "works.test.watch");
    const { permit: streamPermit } = await authorizeRuntimePermit(
      host.modules,
      principal,
      { capability: "works.test.watch", digest: watchDigest },
      "inv-watch-1"
    );
    const streamSignal = streamPermit.signal;
    const streamAbort = new Promise<void>((resolve) => {
      streamSignal.addEventListener("abort", () => resolve(), { once: true });
    });

    const afterRevoke = await host.access.revoke(
      created.id,
      "works.test.watch"
    );
    await streamAbort;
    expect(streamSignal.aborted).toBe(true);
    expect(
      afterRevoke.requests.find(
        (request) => request.capability === "works.test.watch"
      )?.approved
    ).toBe(false);

    const restricted = await host.access.restrict(created.id, {
      capability: "works.test.echo",
      kind: "deny",
      reason: "Policy test",
    });
    expect(restricted.restrictions).toHaveLength(1);
    expect(restricted.restrictions[0]).toMatchObject({
      capability: "works.test.echo",
      kind: "deny",
      reason: "Policy test",
    });
    expect(
      restricted.requests.find(
        (request) => request.capability === "works.test.echo"
      )?.blockedBy
    ).toMatchObject({
      kind: "deny",
      reason: "Policy test",
    });

    await expect(
      authorizeRuntimePermit(
        host.modules,
        principal,
        { capability: "works.test.echo", digest: echoDigest },
        "inv-blocked"
      )
    ).rejects.toMatchObject({ code: "unauthorized" });

    const restrictionId = restricted.restrictions[0]?.id;
    if (!restrictionId) {
      throw new Error("Expected restriction id");
    }
    const lifted = await host.access.liftRestriction(created.id, restrictionId);
    expect(lifted.restrictions).toHaveLength(0);
    const echoAfterLift = lifted.requests.find(
      (request) => request.capability === "works.test.echo"
    );
    expect(echoAfterLift?.approved).toBe(true);
    expect(echoAfterLift?.blockedBy).toBeUndefined();

    expect(moduleInstallationPrincipal(installationId)).toMatchObject({
      id: installationId,
      kind: "module.installation",
    });

    expect(denied("no access").code).toBe("unauthorized");

    await open.return();
    await host.sessions.shutdown();
  });

  it("restarts the running container when networkAccess grant or restriction changes", async () => {
    const root = await tempDir("works-network-grant-");
    const host = installedProcess(
      new MemoryArtifactStore(),
      inlineExecution,
      root
    );
    const created = await host.library.create("Network app");
    const version = await host.release(created.id, "0.1.0", {
      capabilities: [],
      network: {
        destinations: [{ host: "api.example.com", ports: [443] }],
        reason: "Call external API",
      },
    });

    const session = host.sessions.watch(created.id, version.contentId);
    const first = await session.next();
    expect(first.done).toBe(false);
    expect(host.networks).toEqual([null]);

    const nextOrigin = session.next();
    await host.access.approve(created.id, "network");
    const restarted = await nextOrigin;
    expect(restarted.done).toBe(false);
    expect(host.stopped).toHaveBeenCalledTimes(1);
    expect(host.networks.at(-1)).toEqual([
      { host: "api.example.com", ports: [443] },
    ]);

    const afterRevokeOrigin = session.next();
    await host.access.revoke(created.id, "network");
    const downgraded = await afterRevokeOrigin;
    expect(downgraded.done).toBe(false);
    expect(host.stopped).toHaveBeenCalledTimes(2);
    expect(host.networks.at(-1)).toBeNull();

    await session.return();
    await host.sessions.shutdown();
  });

  it(
    "persists grants and restrictions in SQLite authorization store across Works restarts",
    async () => {
      const directory = await tempDir("works-authz-persist-");
      const vault = await openFakeVault();
      let moduleId: string;
      {
        const { works } = await composeTestWorks(directory);
        try {
          const client = createRouterClient(router, {
            context: { ...works.rpc, vault },
          });
          const created = await client.modules.create({
            name: "Persistent authz",
          });
          moduleId = created.id;
          await publishStrict(works.rpc.modules, moduleId, "0.1.0", {
            capabilities: [
              {
                alias: "start",
                capability: "works.execution.start",
                constraints: { workflows: ["works.examples.ticker@1"] },
                reason: "Run ticker workflow",
                version: 1,
              },
            ],
          });
          await client.access.approve({
            capability: "works.execution.start",
            id: moduleId,
          });
          await client.access.restrict({
            capability: "network",
            id: moduleId,
            kind: "deny",
            reason: "Offline only",
          });
        } finally {
          await works.close();
        }
      }

      {
        const { works } = await composeTestWorks(directory);
        try {
          const client = createRouterClient(router, {
            context: { ...works.rpc, vault },
          });
          const access = await client.access.get({ id: moduleId });
          expect(
            access.requests.find(
              (request) => request.capability === "works.execution.start"
            )
          ).toMatchObject({
            approved: true,
          });
          expect(access.restrictions).toHaveLength(1);
          expect(access.restrictions[0]).toMatchObject({
            capability: "network",
            kind: "deny",
            liftable: true,
            reason: "Offline only",
          });
        } finally {
          await works.close();
        }
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );

  it("refuses lifting Vault, global, or other-module restrictions", async () => {
    const root = await tempDir("works-lift-scope-");
    const host = installedProcess(
      new MemoryArtifactStore(),
      inlineExecution,
      root
    );
    const modA = await host.library.create("Module A");
    const modB = await host.library.create("Module B");
    const auth = host.persistence.authorization;

    const vaultRestriction = await auth.restrict({
      kind: "deny",
      reason: "Vault locked",
      scope: {
        action: "vault.read",
        target: { kind: "any" },
      },
    });
    const globalRestriction = await auth.restrict({
      kind: "deny",
      reason: "Global network freeze",
      scope: {
        action: MODULE_CAPABILITY_ACTION,
        target: { kind: "exact", value: "network@1" },
      },
    });
    await host.access.restrict(modB.id, {
      capability: "network",
      kind: "deny",
      reason: "Module B only",
    });
    const modBRestriction = (await host.access.get(modB.id)).restrictions.find(
      (entry) => entry.reason === "Module B only"
    );
    if (!modBRestriction) {
      throw new Error("Expected Module B restriction");
    }

    const modAView = await host.access.get(modA.id);
    const seenGlobal = modAView.restrictions.find(
      (entry) => entry.id === globalRestriction.id
    );
    expect(seenGlobal?.liftable).toBe(false);

    for (const foreignId of [
      vaultRestriction.id,
      globalRestriction.id,
      modBRestriction.id,
    ]) {
      await expect(
        host.access.liftRestriction(modA.id, foreignId)
      ).rejects.toThrow(ModuleAccessError);
      expect(await auth.getRestriction(foreignId as never)).not.toBeNull();
    }

    await host.sessions.shutdown();
  });

  it("records committed access audit observations even when capability restart fails", async () => {
    const root = await tempDir("works-access-audit-fail-");
    const execution = await startTestExecution();
    const host = installedProcess(new MemoryArtifactStore(), execution, root);
    const created = await host.library.create("Failing restart");
    await host.release(created.id, "0.1.0", {
      capabilities: [],
      network: {
        destinations: [{ host: "api.example.com", ports: [443] }],
        reason: "External API",
      },
    });
    const failingAccess = new ModuleAccess({
      capabilities: [
        networkAccess(() => Promise.reject(new Error("container stuck"))),
      ],
      execution,
      library: host.library,
      runtime: host.runtime,
      store: host.modules,
    });

    await expect(failingAccess.approve(created.id, "network")).rejects.toThrow(
      ModuleAccessError
    );
    await expect(failingAccess.revoke(created.id, "network")).rejects.toThrow(
      ModuleAccessError
    );

    const actions = execution.runs
      .list()
      .flatMap((run) => run.observations)
      .flatMap((observation) =>
        observation.kind === "result"
          ? [(observation.data as { action?: string }).action]
          : []
      );
    expect(actions).toContain("approve");
    expect(actions).toContain("revoke");

    await host.sessions.shutdown();
  });

  it("aborts an in-flight Gateway workflow invocation via live Permit when its grant is revoked", async () => {
    const root = await tempDir("works-live-permit-workflow-");
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const registry = new WorkflowRegistry([
      {
        description: "Long-running workflow for live permit revocation test",
        id: "works.test.long",
        input: z.object({}),
        run: async (_input, { signal }) => {
          started.resolve();
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              aborted.resolve();
              resolve();
              return;
            }
            signal.addEventListener(
              "abort",
              () => {
                aborted.resolve();
                resolve();
              },
              { once: true }
            );
          });
          signal.throwIfAborted();
          return { done: true };
        },
        version: 1,
      },
    ]);
    const execution = await startTestExecution({ workflows: registry });
    const workflows = new ModuleWorkflows({
      execution,
      models: {
        route: () => {
          throw new Error("No models");
        },
      },
      registry,
    });
    const store = new MemoryArtifactStore();
    const host = installedProcess(store, execution, root);
    const [startCap] = executionCapabilities(
      { modules: host.modules, workflows },
      registry
    );
    if (!startCap?.provider) {
      throw new Error("Expected start capability");
    }
    const wiredHost = installedProcess(
      new MemoryArtifactStore(),
      execution,
      root,
      executionCapabilities({ modules: host.modules, workflows }, registry)
    );
    const created = await wiredHost.library.create("Permit workflow");
    const version = await wiredHost.release(created.id, "0.1.0", {
      capabilities: [
        {
          alias: "start",
          capability: "works.execution.start",
          constraints: { workflows: ["works.test.long@1"] },
          reason: "Run long workflow",
          version: 1,
        },
      ],
    });
    const [wiredStart] = executionCapabilities(
      { modules: wiredHost.modules, workflows },
      registry
    );
    const registration = wiredStart?.provider?.registration;
    if (registration?.mode !== "unary") {
      throw new Error("Expected unary start registration");
    }

    await wiredHost.access.approve(created.id, "works.execution.start");
    const open = wiredHost.sessions.watch(created.id, version.contentId);
    await open.next();

    const installationId = moduleInstallationId(created.id);
    const context = await wiredHost.modules.getGatewayContext(installationId);
    if (!context) {
      throw new Error("Expected gateway context");
    }
    const principal = {
      contentId: version.contentId,
      generation: context.installation.generation,
      installationId,
      moduleId: version.moduleId,
      runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-permit-1"),
    };

    const launched = (await registration.invoke(
      {
        input: {},
        request: "req-live-permit",
        version: 1,
        workflow: "works.test.long",
      },
      {
        constraints: { workflows: ["works.test.long@1"] },
        invocationId: "inv-live-permit-1",
        principal,
        signal: new AbortController().signal,
      }
    )) as { execution: string };

    await started.promise;
    const cancelSpy = vi.spyOn(workflows, "cancelInstallation");
    const [activeGrant] = await wiredHost.modules.authorization.listGrants({
      action: MODULE_CAPABILITY_ACTION,
      principal: moduleInstallationPrincipal(installationId),
      state: "active",
    });
    if (!activeGrant) {
      throw new Error("Expected active grant for works.execution.start");
    }
    await wiredHost.modules.authorization.revoke(
      { grantId: activeGrant.id, kind: "grant" },
      { reason: "Revoked directly through authorization hub" }
    );

    await aborted.promise;
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(execution.runs.get(launched.execution)?.status).not.toBe("complete");

    await open.return();
    await wiredHost.sessions.shutdown();
    await host.sessions.shutdown();
  });
});
