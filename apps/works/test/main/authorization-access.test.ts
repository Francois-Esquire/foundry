import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  moduleInstallationPrincipal,
  resolveCapabilityDigest,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { router } from "~/main/api";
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
import { moduleInstallationId } from "~/main/modules/runtime/installation";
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

    // Before approval, authorizeRuntimePermit throws unauthorized.
    await expect(
      authorizeRuntimePermit(
        host.modules,
        principal,
        { capability: "works.test.echo", digest: echoDigest },
        "inv-before"
      )
    ).rejects.toMatchObject({ code: "unauthorized" });

    // Approve both grants via ModuleAccess (which persists into @foundry/authorization).
    const afterEcho = await host.access.approve(created.id, "works.test.echo");
    expect(
      afterEcho.requests.find(
        (request) => request.capability === "works.test.echo"
      )?.approved
    ).toBe(true);

    // Verify a Permit is issued through @foundry/authorization.
    const { permit } = await authorizeRuntimePermit(
      host.modules,
      principal,
      { capability: "works.test.echo", digest: echoDigest },
      "inv-echo-1"
    );
    expect(permit.signal.aborted).toBe(false);

    // Approve watch grant, acquire a live Permit, then revoke -> permit signal aborts!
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

    // Apply a "deny" restriction on works.test.echo -> blocks requests and runtime permits!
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

    // Lift the restriction -> previously approved grant becomes active again!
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

    // Verify principal identity matches @foundry/modules convention.
    expect(moduleInstallationPrincipal(installationId)).toMatchObject({
      id: installationId,
      kind: "module.installation",
    });

    // Verify denied helper produces structured gateway denial.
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

    // Approving networkAccess restarts the running session with the approved destination.
    const nextOrigin = session.next();
    await host.access.approve(created.id, "network");
    const restarted = await nextOrigin;
    expect(restarted.done).toBe(false);
    expect(host.stopped).toHaveBeenCalledTimes(1);
    expect(host.networks.at(-1)).toEqual([
      { host: "api.example.com", ports: [443] },
    ]);

    // Revoking networkAccess restarts the session back to unapproved (null).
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
        const { works } = await composeTestWorks(directory, { vault });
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

      // Reopen a brand new composeWorks instance against the same directory.
      {
        const { works } = await composeTestWorks(directory, { vault });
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
            reason: "Offline only",
          });
        } finally {
          await works.close();
        }
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );
});
