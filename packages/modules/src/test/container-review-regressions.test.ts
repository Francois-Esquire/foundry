import type { Permit } from "@foundry/authorization";
import { digestJson } from "@foundry/lib/digest";
import type { Container } from "@foundry/sandbox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeInstanceIdSchema } from "../domain";
import type { ModuleTransport } from "../gateway/types";
import { NETWORK_GRANT } from "../grants";
import {
  type CreateContainerModuleProgramRuntimeOptions,
  createContainerModuleProgramRuntime,
} from "../platform/container-runtime";
import type { ModuleProgramRuntimeHandle } from "../platform/contracts";
import { ModuleProgramRuntimeError } from "../platform/program-runtime";
import {
  createCloudModuleFixture,
  createIdleTransport,
} from "./helpers/cloud-runtime";
import { STRICT_MANIFEST } from "./helpers/module-fixture";

const CONTAINER_ID = "retained-container";
const EGRESS_CUT = /egress has been cut/;
const CONTAINMENT_FAILED = /containment failed/;
const ALLOWLIST = {
  destinations: STRICT_MANIFEST.network.destinations,
  mode: "allowlist",
} as const;
const BOUNDED_KEEP = { ttlMs: 120_000, whenReleased: "keep" } as const;

interface RetainedOptions {
  readonly close?: () => Promise<void>;
  readonly connect?: () => Promise<ModuleTransport>;
  readonly granted?: boolean;
  readonly spec: object;
  readonly stop?: ((id: string) => Promise<void>) | null;
}

async function retained(options: RetainedOptions) {
  const fixture = await createCloudModuleFixture({
    installationName: "retained-inst",
    manifest: STRICT_MANIFEST,
    moduleName: "retained-mod",
  });
  const principal = {
    id: fixture.installationId,
    kind: "module.installation",
  } as const;
  if (options.granted === true) {
    await fixture.store.authorization.grant({
      holder: { kind: "exact", principal },
      requestedBy: { id: "host", kind: "module.host" },
      scope: {
        action: "module.capability",
        constraintsDigest: await digestJson(
          STRICT_MANIFEST.network.destinations
        ),
        target: {
          kind: "exact",
          value: `${NETWORK_GRANT.capability}@${NETWORK_GRANT.version}`,
        },
      },
    });
  }
  const linked = await fixture.store.setInstallationContainerId({
    containerId: CONTAINER_ID,
    expectedGeneration: fixture.installation.generation,
    installationId: fixture.installationId,
    now: Date.parse("2026-11-28T00:00:01.000Z"),
  });

  const close = vi.fn(options.close ?? (() => Promise.resolve()));
  const container = {
    close,
    id: CONTAINER_ID,
    ports: {
      endpoint: () =>
        Promise.resolve({
          access: "private",
          protocol: "http",
          url: "http://127.0.0.1:3000",
        }),
    },
    services: {
      start: vi.fn(),
      stop: vi.fn(() => Promise.resolve()),
    },
  };
  const open = vi.fn(() => Promise.resolve(container as unknown as Container));
  const stop =
    options.stop === null
      ? undefined
      : vi.fn(options.stop ?? (() => Promise.resolve()));

  const permits: Permit[] = [];
  const { authorization } = fixture.store;
  const authorize = authorization.authorize.bind(authorization);
  vi.spyOn(authorization, "authorize").mockImplementation(async (...args) => {
    const outcome = await authorize(...args);
    if (outcome.kind === "permitted") {
      vi.spyOn(outcome.permit, "release");
      permits.push(outcome.permit);
    }
    return outcome;
  });

  const containers = {
    capabilities: {},
    delete: vi.fn(() => Promise.reject(new Error("unexpected delete"))),
    get: vi.fn(() => Promise.resolve({ spec: JSON.stringify(options.spec) })),
    open,
    restart: vi.fn(() => Promise.reject(new Error("unexpected restart"))),
    start: vi.fn(() => Promise.reject(new Error("unexpected start"))),
    ...(stop === undefined ? {} : { stop }),
  } as unknown as CreateContainerModuleProgramRuntimeOptions["containers"];

  const runtime = createContainerModuleProgramRuntime({
    containers,
    fetch: vi.fn<typeof fetch>(() => Promise.resolve(new Response("ok"))),
    store: fixture.store,
    transport: {
      connect:
        options.connect ??
        (() => Promise.resolve(createIdleTransport().transport)),
    },
  });
  const attachRuntime = runtime.attach;
  if (attachRuntime === undefined) {
    throw new Error("Expected the container runtime to support attach");
  }
  return {
    attach: () =>
      attachRuntime({
        containerId: CONTAINER_ID,
        generation: linked.generation,
        installationId: fixture.installationId,
        runtimeInstanceId: runtimeInstanceIdSchema.parse(CONTAINER_ID),
        version: fixture.version,
      }),
    close,
    open,
    permits,
    revoke: () =>
      fixture.store.authorization.revoke(
        { kind: "principal", principal },
        "network revoked while attached"
      ),
    stop,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("container runtime review regressions", () => {
  describe("attach failure after acquire", () => {
    it("closes a non-detachable container and releases its network permit", async () => {
      const connectError = new Error("gateway refused");
      const subject = await retained({
        connect: () => Promise.reject(connectError),
        granted: true,
        spec: { network: ALLOWLIST },
      });

      await expect(subject.attach()).rejects.toBe(connectError);

      expect(subject.close).toHaveBeenCalledTimes(1);
      expect(subject.permits).toHaveLength(1);
      expect(subject.permits[0]?.release).toHaveBeenCalled();
      expect(subject.stop).not.toHaveBeenCalled();
    });

    it("detaches a detachable container and releases its network permit", async () => {
      const connectError = new Error("gateway refused");
      const subject = await retained({
        connect: () => Promise.reject(connectError),
        granted: true,
        spec: { lifetime: BOUNDED_KEEP, network: ALLOWLIST },
      });

      await expect(subject.attach()).rejects.toBe(connectError);

      expect(subject.close).toHaveBeenCalledTimes(1);
      expect(subject.permits[0]?.release).toHaveBeenCalled();
      expect(subject.stop).not.toHaveBeenCalled();
    });

    it("reports a failed release alongside the original attach failure", async () => {
      const connectError = new Error("gateway refused");
      const closeError = new Error("close failed");
      const subject = await retained({
        close: () => Promise.reject(closeError),
        connect: () => Promise.reject(connectError),
        granted: true,
        spec: { network: ALLOWLIST },
      });

      const failure = await subject.attach().then(
        () => undefined,
        (error: unknown) => error
      );

      expect(failure).toMatchObject({
        cause: { errors: [connectError, closeError] },
        name: "ModuleRuntimeCleanupError",
      });
      expect(subject.permits[0]?.release).toHaveBeenCalled();
    });

    it("rejects detach of a non-detachable handle instead of throwing", async () => {
      const subject = await retained({ spec: { network: "none" } });
      const handle = await subject.attach();

      let pending: Promise<void> | undefined;
      expect(() => {
        pending = handle.detach?.("handoff");
      }).not.toThrow();
      await expect(pending).rejects.toMatchObject({
        code: "detach-unsupported",
      });

      await handle.stop("stopped");
    });
  });

  describe("stopping a retained container", () => {
    async function attachedKeep(
      options: Pick<RetainedOptions, "close" | "stop">
    ): Promise<{
      readonly handle: ModuleProgramRuntimeHandle;
      readonly subject: Awaited<ReturnType<typeof retained>>;
    }> {
      const subject = await retained({
        ...options,
        spec: { lifetime: BOUNDED_KEEP, network: "none" },
      });
      return { handle: await subject.attach(), subject };
    }

    it("still stops the container when closing the handle fails", async () => {
      const closeError = new Error("close failed");
      const { handle, subject } = await attachedKeep({
        close: () => Promise.reject(closeError),
      });

      await expect(handle.stop("stopped")).rejects.toMatchObject({
        cause: closeError,
      });

      expect(subject.stop).toHaveBeenCalledWith(CONTAINER_ID);
    });

    it("reports close and stop failures together", async () => {
      const closeError = new Error("close failed");
      const stopError = new Error("stop failed");
      const { handle } = await attachedKeep({
        close: () => Promise.reject(closeError),
        stop: () => Promise.reject(stopError),
      });

      const failure = await handle.stop("stopped").then(
        () => undefined,
        (error: unknown) => error
      );

      expect(failure).toBeInstanceOf(AggregateError);
      const { cause } = failure as AggregateError;
      expect(cause).toBeInstanceOf(AggregateError);
      expect((cause as AggregateError).errors).toEqual([closeError, stopError]);
    });

    it("only closes a container that stops on release", async () => {
      const subject = await retained({ spec: { network: "none" } });
      const handle = await subject.attach();

      await handle.stop("stopped");

      expect(subject.close).toHaveBeenCalledTimes(1);
      expect(subject.stop).not.toHaveBeenCalled();
    });
  });

  describe("revoked network grant on attach", () => {
    it("reports egress cut only after the container stops", async () => {
      const subject = await retained({ spec: { network: ALLOWLIST } });

      const failure = await subject.attach().then(
        () => undefined,
        (error: unknown) => error
      );

      expect(failure).toBeInstanceOf(ModuleProgramRuntimeError);
      expect(failure).toMatchObject({
        code: "network-unauthorized",
        message: expect.stringMatching(EGRESS_CUT),
      });
      expect(subject.stop).toHaveBeenCalledWith(CONTAINER_ID);
      expect(subject.open).not.toHaveBeenCalled();
    });

    it("reports failed containment with the stop error as its cause", async () => {
      const stopError = new Error("stop failed");
      const subject = await retained({
        spec: { network: ALLOWLIST },
        stop: () => Promise.reject(stopError),
      });

      const failure = await subject.attach().then(
        () => undefined,
        (error: unknown) => error
      );

      expect(failure).toBeInstanceOf(ModuleProgramRuntimeError);
      expect(failure).toMatchObject({
        cause: stopError,
        code: "network-unauthorized",
        message: expect.stringMatching(CONTAINMENT_FAILED),
      });
      expect((failure as Error).message).not.toMatch(EGRESS_CUT);
      expect(subject.open).not.toHaveBeenCalled();
    });

    it("reports failed containment when the driver cannot stop containers", async () => {
      const subject = await retained({
        spec: { network: ALLOWLIST },
        stop: null,
      });

      const failure = await subject.attach().then(
        () => undefined,
        (error: unknown) => error
      );

      expect(failure).toBeInstanceOf(ModuleProgramRuntimeError);
      expect(failure).toMatchObject({
        code: "network-unauthorized",
        message: expect.stringMatching(CONTAINMENT_FAILED),
      });
      expect((failure as Error).message).not.toMatch(EGRESS_CUT);
      expect(subject.open).not.toHaveBeenCalled();
    });
  });

  describe("network permit revoked while attached", () => {
    it("reports a failed stop of the retained container", async () => {
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const stopError = new Error("stop failed");
      const subject = await retained({
        granted: true,
        spec: { lifetime: BOUNDED_KEEP, network: ALLOWLIST },
        stop: () => Promise.reject(stopError),
      });
      await subject.attach();

      await subject.revoke();

      await vi.waitFor(() => {
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(CONTAINER_ID),
          stopError
        );
      });
      expect(subject.close).toHaveBeenCalled();
    });

    it("reports a retained container the driver cannot stop", async () => {
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const subject = await retained({
        granted: true,
        spec: { lifetime: BOUNDED_KEEP, network: ALLOWLIST },
        stop: null,
      });
      await subject.attach();

      await subject.revoke();

      await vi.waitFor(() => {
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(CONTAINER_ID),
          expect.any(Error)
        );
      });
    });
  });
});
