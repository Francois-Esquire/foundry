import type { StorageSubscription } from "@foundry/core/storage";
import { describe, expect, it } from "vitest";
import { MemoryWorkspaceStore } from "../store/memory";
import { Workspaces } from "../workspaces";

describe("Workspaces.closeAll bounded shutdown", () => {
  it("bounds closeAll(timeoutMs) and constructor drainTimeoutMs when an observation refresh hangs and keeps eventual cleanup attached", async () => {
    let scanCount = 0;
    let triggerChange: (() => void) | undefined;
    let subscriptionClosed = false;
    const scanBlocked = Promise.withResolvers<void>();
    const releaseScan = Promise.withResolvers<void>();
    const waited: Promise<unknown>[] = [];

    const workspaces = new Workspaces({
      drainTimeoutMs: 20,
      store: new MemoryWorkspaceStore(),
      waitUntil: (promise) => {
        waited.push(promise);
      },
    }).extend({
      applies: () => true,
      identify: ({ mem }: { readonly mem: string }) => ({
        name: mem,
        source: { kind: "blocked", path: `blocked:${mem}`, sourceId: null },
      }),
      name: "blocked",
      ref: "mem" as const,
      source: () => ({
        scan: async () => {
          scanCount += 1;
          if (scanCount === 3) {
            scanBlocked.resolve();
            await releaseScan.promise;
          }
          return [];
        },
        watch(onChanged: () => void): Promise<StorageSubscription> {
          triggerChange = onChanged;
          return Promise.resolve({
            close: () => {
              subscriptionClosed = true;
              return Promise.resolve();
            },
          });
        },
      }),
    });

    await workspaces.load({ mem: "ws" }, { observe: true });
    triggerChange?.();
    await scanBlocked.promise;

    const started = Date.now();
    await workspaces.closeAll();
    expect(Date.now() - started).toBeLessThan(200);
    expect(subscriptionClosed).toBe(true);

    releaseScan.resolve();
    await Promise.all(waited);
  });

  it("bounds closeAll(signal) when a pending opening is blocked in attach()", async () => {
    const attachEntered = Promise.withResolvers<void>();
    const releaseAttach = Promise.withResolvers<void>();
    let gate: Promise<void> | undefined;
    let cleanedUp = false;
    const waited: Promise<unknown>[] = [];

    const workspaces = new Workspaces({
      store: new MemoryWorkspaceStore(),
      waitUntil: (promise) => {
        waited.push(promise);
      },
    }).extend({
      applies: () => true,
      attach() {
        return {
          async start() {
            const currentGate = gate;
            if (currentGate !== undefined) {
              gate = undefined;
              attachEntered.resolve();
              await currentGate;
            }
          },
          stop() {
            cleanedUp = true;
          },
        };
      },
      identify: ({ mem }: { readonly mem: string }) => ({
        name: mem,
        source: { kind: "slow", path: `slow:${mem}`, sourceId: null },
      }),
      name: "slow",
      ref: "mem" as const,
      source: () => ({
        scan: () => Promise.resolve([]),
      }),
    });

    const seeded = await workspaces.load({ mem: "ws-slow" });
    await workspaces.close(seeded.id);
    cleanedUp = false;

    gate = releaseAttach.promise;
    const opening = workspaces.open(seeded.id);
    opening.catch(() => undefined);
    await attachEntered.promise;

    const controller = new AbortController();
    const abortReason = new Error("shutdown-abort");
    const closing = workspaces.closeAll({ signal: controller.signal });
    setTimeout(() => controller.abort(abortReason), 15);
    await expect(closing).rejects.toBe(abortReason);

    releaseAttach.resolve();
    await Promise.all(waited);
    expect(cleanedUp).toBe(true);
  });
});
