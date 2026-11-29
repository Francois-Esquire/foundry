import { describe, expect, it } from "vitest";

import type { Installation, RuntimeInstanceId } from "../../domain";
import { MAX_START_ATTEMPTS, runtimeInstanceIdSchema } from "../../domain";
import {
  ModuleStoreConflictError,
  ModuleStoreNotFoundError,
} from "../../errors";
import type { Modules } from "../../modules";
import type { ModulesHarness } from "./describe-modules";

const A = "replica-a";
const B = "replica-b";
const LEASE = 5000;
const RUNTIME: RuntimeInstanceId = runtimeInstanceIdSchema.parse("runtime-1");

function walker(store: Modules, created: Installation) {
  let now = created.createdAt;
  const tick = () => {
    now += 1;
    return now;
  };
  const held = (installation: Installation, holder = A) => ({
    expectedGeneration: installation.generation,
    holder,
    installationId: installation.id,
    now: tick(),
  });
  const start = (
    installation: Installation,
    by: "user" | "automatic" = "user",
    holder = A
  ) =>
    store.startInstallation({
      ...held(installation, holder),
      by,
      leaseExpiresAt: LEASE,
    });
  const activate = (installation: Installation, holder = A) =>
    store.settleInstallation({
      ...held(installation, holder),
      leaseExpiresAt: LEASE + 1,
      runtimeInstanceId: RUNTIME,
      to: "active",
    });
  const stop = (
    installation: Installation,
    by: "user" | "release" | "failure" | "takeover",
    holder = A
  ) =>
    store.stopInstallation({
      ...held(installation, holder),
      by,
      ...(by === "takeover"
        ? {
            expectedHolder: installation.holder,
            expectedLeaseExpiresAt: installation.leaseExpiresAt,
          }
        : {}),
      leaseExpiresAt: LEASE,
    });
  const settle = (
    installation: Installation,
    to: "detached" | "stopped",
    holder = A
  ) => store.settleInstallation({ ...held(installation, holder), to });
  const attach = (installation: Installation, holder = B) =>
    store.attachInstallation({
      ...held(installation, holder),
      expectedHolder: installation.holder,
      expectedLeaseExpiresAt: installation.leaseExpiresAt,
      leaseExpiresAt: LEASE + 2,
      runtimeInstanceId: RUNTIME,
    });
  const active = async () => activate(await start(created));
  const detached = async () => settle(await active(), "detached");
  const failed = async (from: Installation = created) => {
    let installation = await start(from);
    for (let attempt = 1; attempt <= MAX_START_ATTEMPTS; attempt += 1) {
      installation = await settle(
        await stop(installation, "failure"),
        "stopped"
      );
      if (installation.status === "idle") {
        installation = await start(installation, "automatic");
      }
    }
    return installation;
  };
  return {
    activate,
    active,
    attach,
    detached,
    failed,
    renew: (installation: Installation, holder = A) =>
      store.renewInstallationLease({
        ...held(installation, holder),
        leaseExpiresAt: LEASE + 9,
      }),
    settle,
    start,
    stop,
  };
}

export function describeInstallationLifecycle(
  name: string,
  createHarness: () => Promise<ModulesHarness>
): void {
  async function withLifecycle(
    run: (
      lifecycle: ReturnType<typeof walker>,
      context: { readonly created: Installation; readonly store: Modules }
    ) => Promise<void>
  ): Promise<void> {
    const harness = await createHarness();
    try {
      const created = await harness.store.createInstallation(
        harness.installation
      );
      await run(walker(harness.store, created), {
        created,
        store: harness.store,
      });
    } finally {
      await harness.dispose?.();
    }
  }

  describe(`${name} Installation lifecycle`, () => {
    it("starts a user's Installation from idle or failed, enabling it under the claimant", async () => {
      await withLifecycle(async (lifecycle, { created }) => {
        const starting = await lifecycle.start(created);
        expect(starting).toMatchObject({
          enabled: true,
          generation: 1,
          holder: A,
          leaseExpiresAt: LEASE,
          runtimeInstanceId: null,
          startAttempts: 0,
          status: "starting",
        });
        const failed = await lifecycle.failed(
          await lifecycle.settle(
            await lifecycle.stop(starting, "release"),
            "stopped"
          )
        );
        expect(failed).toMatchObject({
          startAttempts: MAX_START_ATTEMPTS,
          status: "failed",
        });
        await expect(lifecycle.start(failed)).resolves.toMatchObject({
          startAttempts: 0,
          status: "starting",
        });
      });
    });

    it("starts automatically only an enabled idle Installation", async () => {
      await withLifecycle(async (lifecycle, { created }) => {
        await expect(
          lifecycle.start(created, "automatic")
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
        const released = await lifecycle.settle(
          await lifecycle.stop(await lifecycle.active(), "release"),
          "stopped"
        );
        expect(released).toMatchObject({ enabled: true, status: "idle" });
        await expect(
          lifecycle.start(released, "automatic")
        ).resolves.toMatchObject({ enabled: true, status: "starting" });
      });
    });

    it("never starts an Installation that is already owned or retained", async () => {
      await withLifecycle(async (lifecycle, { created }) => {
        const starting = await lifecycle.start(created);
        await expect(
          lifecycle.start(starting, "user", B)
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
        const detached = await lifecycle.settle(
          await lifecycle.activate(starting),
          "detached"
        );
        await expect(lifecycle.start(detached)).rejects.toBeInstanceOf(
          ModuleStoreConflictError
        );
      });
    });

    it("settles a start active only for its holder, keeping the generation", async () => {
      await withLifecycle(async (lifecycle, { created }) => {
        const starting = await lifecycle.start(created);
        await expect(lifecycle.activate(starting, B)).rejects.toBeInstanceOf(
          ModuleStoreConflictError
        );
        await expect(lifecycle.activate(starting)).resolves.toMatchObject({
          generation: starting.generation,
          holder: A,
          leaseExpiresAt: LEASE + 1,
          runtimeInstanceId: RUNTIME,
          status: "active",
        });
      });
    });

    it("detaches an active Installation, keeping its runtime instance and dropping its holder", async () => {
      await withLifecycle(async (lifecycle) => {
        const active = await lifecycle.active();
        await expect(
          lifecycle.settle(active, "detached", B)
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
        await expect(
          lifecycle.settle(active, "detached")
        ).resolves.toMatchObject({
          enabled: true,
          generation: active.generation,
          holder: null,
          leaseExpiresAt: null,
          runtimeInstanceId: RUNTIME,
          status: "detached",
        });
      });
    });

    it("attaches a detached Installation, or one whose holder it observed, at the same generation", async () => {
      await withLifecycle(async (lifecycle) => {
        const detached = await lifecycle.detached();
        const attached = await lifecycle.attach(detached);
        expect(attached).toMatchObject({
          generation: detached.generation,
          holder: B,
          leaseExpiresAt: LEASE + 2,
          runtimeInstanceId: RUNTIME,
          status: "active",
        });
        await expect(lifecycle.attach(detached, A)).rejects.toBeInstanceOf(
          ModuleStoreConflictError
        );
        await expect(lifecycle.attach(attached, A)).resolves.toMatchObject({
          holder: A,
          status: "active",
        });
      });
    });

    it("refuses to attach an Installation with no running Program", async () => {
      await withLifecycle(async (lifecycle, { created }) => {
        await expect(lifecycle.attach(created)).rejects.toBeInstanceOf(
          ModuleStoreConflictError
        );
        await expect(
          lifecycle.attach(await lifecycle.start(created))
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
      });
    });

    it("stops a user's idle or failed Installation without a teardown", async () => {
      await withLifecycle(async (lifecycle, { created }) => {
        const stopped = await lifecycle.stop(created, "user");
        expect(stopped).toMatchObject({
          enabled: false,
          generation: 1,
          holder: null,
          status: "idle",
        });
        const failed = await lifecycle.failed(stopped);
        await expect(lifecycle.stop(failed, "user")).resolves.toMatchObject({
          enabled: false,
          holder: null,
          status: "idle",
        });
      });
    });

    it("stops a user's starting, active, or detached Installation under the claimant, pre-empting any holder", async () => {
      await withLifecycle(async (lifecycle, { created }) => {
        const starting = await lifecycle.start(created);
        await expect(
          lifecycle.stop(starting, "user", B)
        ).resolves.toMatchObject({
          enabled: false,
          generation: starting.generation + 1,
          holder: B,
          status: "stopping",
        });
      });
      await withLifecycle(async (lifecycle) => {
        const active = await lifecycle.active();
        await expect(lifecycle.stop(active, "user", B)).resolves.toMatchObject({
          enabled: false,
          holder: B,
          runtimeInstanceId: RUNTIME,
          status: "stopping",
        });
      });
      await withLifecycle(async (lifecycle) => {
        const detached = await lifecycle.detached();
        await expect(lifecycle.stop(detached, "user")).resolves.toMatchObject({
          enabled: false,
          holder: A,
          runtimeInstanceId: RUNTIME,
          status: "stopping",
        });
      });
    });

    it("leaves a stopping Installation's teardown to its holder when a user stops it", async () => {
      await withLifecycle(async (lifecycle) => {
        const stopping = await lifecycle.stop(
          await lifecycle.active(),
          "release"
        );
        const stopped = await lifecycle.stop(stopping, "user", B);
        expect(stopped).toMatchObject({
          enabled: false,
          generation: stopping.generation + 1,
          holder: A,
          status: "stopping",
        });
        await expect(
          lifecycle.settle(stopping, "stopped")
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
        await expect(
          lifecycle.settle(stopped, "stopped")
        ).resolves.toMatchObject({ enabled: false, status: "idle" });
      });
    });

    it("releases a starting, active, or detached Installation without changing whether it should run", async () => {
      await withLifecycle(async (lifecycle, { created }) => {
        const starting = await lifecycle.start(created);
        await expect(
          lifecycle.stop(starting, "release")
        ).resolves.toMatchObject({
          enabled: true,
          startAttempts: 0,
          status: "stopping",
        });
      });
      await withLifecycle(async (lifecycle) => {
        const active = await lifecycle.active();
        await expect(
          lifecycle.stop(active, "release", B)
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
        await expect(lifecycle.stop(active, "release")).resolves.toMatchObject({
          enabled: true,
          holder: A,
          runtimeInstanceId: RUNTIME,
          startAttempts: 0,
          status: "stopping",
        });
      });
      await withLifecycle(async (lifecycle) => {
        const detached = await lifecycle.detached();
        await expect(
          lifecycle.stop(detached, "release", B)
        ).resolves.toMatchObject({
          enabled: true,
          holder: B,
          status: "stopping",
        });
      });
    });

    it("spends one start attempt when its holder reports a failure", async () => {
      await withLifecycle(async (lifecycle, { created }) => {
        const starting = await lifecycle.start(created);
        await expect(
          lifecycle.stop(starting, "failure", B)
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
        const failedStart = await lifecycle.stop(starting, "failure");
        expect(failedStart).toMatchObject({
          enabled: true,
          startAttempts: 1,
          status: "stopping",
        });
        const retried = await lifecycle.start(
          await lifecycle.settle(failedStart, "stopped"),
          "automatic"
        );
        const failedProgram = await lifecycle.stop(
          await lifecycle.activate(retried),
          "failure"
        );
        expect(failedProgram).toMatchObject({
          startAttempts: 2,
          status: "stopping",
        });
        await expect(
          lifecycle.stop(failedProgram, "failure")
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
      });
    });

    it("takes over a dead holder's Installation, spending an attempt only for an interrupted start", async () => {
      await withLifecycle(async (lifecycle, { created }) => {
        const starting = await lifecycle.start(created);
        await expect(
          lifecycle.stop(starting, "takeover", B)
        ).resolves.toMatchObject({
          enabled: true,
          generation: starting.generation + 1,
          holder: B,
          startAttempts: 1,
          status: "stopping",
        });
      });
      await withLifecycle(async (lifecycle) => {
        const active = await lifecycle.active();
        const taken = await lifecycle.stop(active, "takeover", B);
        expect(taken).toMatchObject({
          holder: B,
          runtimeInstanceId: RUNTIME,
          startAttempts: 0,
          status: "stopping",
        });
        await expect(
          lifecycle.stop(taken, "takeover", A)
        ).resolves.toMatchObject({
          holder: A,
          startAttempts: 0,
          status: "stopping",
        });
      });
    });

    it("refuses a take-over when the owner it observed has since renewed or moved", async () => {
      await withLifecycle(async (lifecycle, { created, store }) => {
        const starting = await lifecycle.start(created);
        await lifecycle.renew(starting);
        await expect(
          lifecycle.stop(starting, "takeover", B)
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
        await expect(
          lifecycle.stop(created, "takeover", B)
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
        expect(
          (await store.getGatewayContext(created.id))?.installation
        ).toMatchObject({ holder: A, status: "starting" });
      });
    });

    it("settles a teardown idle, or failed once an enabled Installation spends its budget", async () => {
      await withLifecycle(async (lifecycle) => {
        const stopping = await lifecycle.stop(
          await lifecycle.active(),
          "release"
        );
        await expect(
          lifecycle.settle(stopping, "stopped", B)
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
        await expect(lifecycle.settle(stopping, "stopped")).resolves.toEqual(
          expect.objectContaining({
            enabled: true,
            generation: stopping.generation,
            holder: null,
            leaseExpiresAt: null,
            runtimeInstanceId: null,
            status: "idle",
          })
        );
      });
      await withLifecycle(async (lifecycle) => {
        expect(await lifecycle.failed()).toMatchObject({
          enabled: true,
          holder: null,
          startAttempts: MAX_START_ATTEMPTS,
          status: "failed",
        });
      });
    });

    it("settles a spent budget idle when the user has stopped the Installation", async () => {
      await withLifecycle(async (lifecycle, { created }) => {
        let installation = await lifecycle.start(created);
        for (let attempt = 1; attempt < MAX_START_ATTEMPTS; attempt += 1) {
          installation = await lifecycle.start(
            await lifecycle.settle(
              await lifecycle.stop(installation, "failure"),
              "stopped"
            ),
            "automatic"
          );
        }
        const last = await lifecycle.stop(installation, "failure");
        const stopped = await lifecycle.stop(last, "user", B);
        await expect(
          lifecycle.settle(stopped, "stopped")
        ).resolves.toMatchObject({
          enabled: false,
          startAttempts: MAX_START_ATTEMPTS,
          status: "idle",
        });
      });
    });

    it("renews a lease only for the holder of an owned Installation", async () => {
      await withLifecycle(async (lifecycle, { created }) => {
        await expect(lifecycle.renew(created)).rejects.toBeInstanceOf(
          ModuleStoreConflictError
        );
        const active = await lifecycle.active();
        await expect(lifecycle.renew(active, B)).rejects.toBeInstanceOf(
          ModuleStoreConflictError
        );
        await expect(lifecycle.renew(active)).resolves.toMatchObject({
          generation: active.generation,
          leaseExpiresAt: LEASE + 9,
          status: "active",
        });
      });
    });

    it("selects a version only while nothing runs, leaving a failed Installation idle with a fresh budget", async () => {
      const harness = await createHarness();
      try {
        const created = await harness.store.createInstallation(
          harness.installation
        );
        const lifecycle = walker(harness.store, created);
        const active = await lifecycle.active();
        await expect(
          harness.store.selectInstallationVersion({
            expectedGeneration: active.generation,
            installationId: created.id,
            now: created.createdAt + 50,
            version: harness.alternateVersion,
          })
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
        const idle = await lifecycle.settle(
          await lifecycle.stop(active, "release"),
          "stopped"
        );
        const failed = await walker(harness.store, idle).failed();
        await expect(
          harness.store.selectInstallationVersion({
            expectedGeneration: failed.generation,
            installationId: created.id,
            now: created.createdAt + 60,
            version: harness.alternateVersion,
          })
        ).resolves.toMatchObject({
          contentId: harness.alternateVersion.contentId,
          enabled: true,
          generation: failed.generation + 1,
          startAttempts: 0,
          status: "idle",
        });
      } finally {
        await harness.dispose?.();
      }
    });

    it("deletes an Installation only while nothing runs", async () => {
      await withLifecycle(async (lifecycle, { created, store }) => {
        const active = await lifecycle.active();
        await expect(
          store.deleteInstallation({
            expectedGeneration: active.generation,
            installationId: created.id,
          })
        ).rejects.toBeInstanceOf(ModuleStoreConflictError);
        const idle = await lifecycle.settle(
          await lifecycle.stop(active, "user"),
          "stopped"
        );
        await store.deleteInstallation({
          expectedGeneration: idle.generation,
          installationId: created.id,
        });
        expect(await store.getGatewayContext(created.id)).toBeNull();
      });
    });

    it("refuses every transition at a stale generation or for a missing Installation", async () => {
      await withLifecycle(async (lifecycle, { created }) => {
        const starting = await lifecycle.start(created);
        await expect(lifecycle.start(created)).rejects.toBeInstanceOf(
          ModuleStoreConflictError
        );
        await expect(lifecycle.stop(created, "user")).rejects.toBeInstanceOf(
          ModuleStoreConflictError
        );
        await expect(lifecycle.activate(created)).rejects.toBeInstanceOf(
          ModuleStoreConflictError
        );
        await expect(
          lifecycle.start({ ...starting, id: "missing" as Installation["id"] })
        ).rejects.toBeInstanceOf(ModuleStoreNotFoundError);
      });
    });
  });
}
