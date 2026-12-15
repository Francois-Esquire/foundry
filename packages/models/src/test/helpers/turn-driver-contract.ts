import type {
  HarnessPermissionProfile,
  HarnessToolEvent,
  HarnessTurnDriver,
  StreamPart,
} from "@foundry/core/agents";
import { tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { collect, runOptions } from "./fake-app-server";

const ACTIVE_TURN_ERROR = /already has an active turn/;

export interface TurnDriverContractFixture {
  readonly driver: HarnessTurnDriver;
  readonly emitLatePartAfterFinish: (text: string) => void;
  readonly emitSplitUtf8AndFinish?: (text: string) => void;
  readonly emitStderr: (text: string) => void;
  readonly emitTextAndFinish: (text: string) => void;
  readonly emitTextFinishAndExit?: (text: string) => void;
  readonly failProcess: () => void;
  readonly finishDeferredTurn?: () => void;
  readonly invokeHostTool?: (call: {
    readonly input: unknown;
    readonly toolCallId: string;
    readonly toolName: string;
  }) => Promise<void> | void;
  readonly isChildKilled: () => boolean;
  readonly profile: HarnessPermissionProfile;
}

export function describeTurnDriverContract(
  name: string,
  createFixture: () => TurnDriverContractFixture
): void {
  describe(`${name} turn driver contract`, () => {
    it("allows only one active turn at a time", async () => {
      const fixture = createFixture();
      const first = await fixture.driver.run(
        runOptions({ profile: fixture.profile })
      );
      const firstParts = collect(first);

      await expect(
        fixture.driver.run(runOptions({ profile: fixture.profile })),
        "concurrent turn rejected"
      ).rejects.toThrow(ACTIVE_TURN_ERROR);

      fixture.emitTextAndFinish("first turn");
      await firstParts;

      const second = await fixture.driver.run(
        runOptions({ profile: fixture.profile })
      );
      const secondParts = collect(second);
      fixture.emitTextAndFinish("second turn");
      expect(await secondParts, "subsequent turn succeeds").toContainEqual(
        expect.objectContaining({ text: "second turn", type: "text-delta" })
      );
      await fixture.driver.close?.();
    });

    it("fires onSessionId once before the first stream part", async () => {
      const fixture = createFixture();
      const events: string[] = [];
      const sessionIds: string[] = [];

      const stream = await fixture.driver.run(
        runOptions({
          onSessionId: async (id) => {
            sessionIds.push(id);
            events.push("session");
          },
          profile: fixture.profile,
        })
      );

      const partsPromise = (async () => {
        const seen: StreamPart[] = [];
        for await (const part of stream) {
          events.push(`part:${part.type}`);
          seen.push(part);
        }
        return seen;
      })();

      fixture.emitTextAndFinish("hello");
      const parts = await partsPromise;

      expect(sessionIds, "single native session id").toHaveLength(1);
      expect(sessionIds[0]?.length, "non-empty session id").toBeGreaterThan(0);
      expect(parts.length, "stream emitted parts").toBeGreaterThan(0);
      expect(events[0], "onSessionId precedes first stream part").toBe(
        "session"
      );
      expect(
        events.filter((entry) => entry === "session"),
        "onSessionId fires once"
      ).toHaveLength(1);
      await fixture.driver.close?.();
    });

    it("emits no late parts after finish and does not leak prior-turn events into the next turn", async () => {
      const fixture = createFixture();
      const lateText = "stale-prior-turn-part";
      const first = await fixture.driver.run(
        runOptions({ profile: fixture.profile })
      );
      const firstPartsPromise = collect(first);

      fixture.emitTextAndFinish("complete");
      fixture.emitLatePartAfterFinish(lateText);
      const firstParts = (await firstPartsPromise) as StreamPart[];

      expect(
        firstParts
          .filter((part) => part.type === "text-delta")
          .map((part) => part.text),
        "first turn excludes late prior-turn part"
      ).toEqual(["complete"]);

      const second = await fixture.driver.run(
        runOptions({ profile: fixture.profile })
      );
      const secondPartsPromise = collect(second);
      fixture.emitTextAndFinish("second-turn-only");
      const secondParts = (await secondPartsPromise) as StreamPart[];

      expect(
        secondParts
          .filter((part) => part.type === "text-delta")
          .map((part) => part.text),
        "second turn contains only its own events and zero stale parts"
      ).toEqual(["second-turn-only"]);
      await fixture.driver.close?.();
    });

    it("does not leak raw CLI stderr into turn stream errors on process exit", async () => {
      const fixture = createFixture();
      const secret = "Authorization: Bearer synthetic-review-secret";
      const stream = await fixture.driver.run(
        runOptions({ profile: fixture.profile })
      );
      const partsPromise = collect(stream);

      fixture.emitStderr(`${secret}\n`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      fixture.failProcess();

      const parts = (await partsPromise) as StreamPart[];
      const errorPart = parts.find((part) => part.type === "error");
      expect(errorPart, "stream yields an error part").toBeDefined();
      const message =
        errorPart?.type === "error" && errorPart.error instanceof Error
          ? errorPart.error.message
          : String(errorPart?.type === "error" ? errorPart.error : "");
      expect(message, "redacts raw stderr token").not.toContain(
        "synthetic-review-secret"
      );
      expect(message, "redacts raw stderr header").not.toContain(
        "Authorization"
      );
      await fixture.driver.close?.();
    });

    it("yields a terminal outcome on abort and frees the driver", async () => {
      const fixture = createFixture();
      const abort = new AbortController();
      const first = await fixture.driver.run(
        runOptions({ profile: fixture.profile, signal: abort.signal })
      );
      const firstPartsPromise = collect(first);

      abort.abort(new Error("caller canceled"));
      const firstParts = (await firstPartsPromise) as StreamPart[];
      expect(
        firstParts.some(
          (part) => part.type === "abort" || part.type === "error"
        ),
        "terminal abort or error part"
      ).toBe(true);

      const second = await fixture.driver.run(
        runOptions({ profile: fixture.profile })
      );
      const secondPartsPromise = collect(second);
      fixture.emitTextAndFinish("recovered");
      const secondParts = await secondPartsPromise;
      expect(secondParts, "driver accepts new turn after abort").toContainEqual(
        expect.objectContaining({ text: "recovered", type: "text-delta" })
      );
      await fixture.driver.close?.();
    });

    it("cleans up and frees the driver when iterator return() is called before the first next() or during a pending next()", async () => {
      const fixture = createFixture();
      const first = await fixture.driver.run(
        runOptions({ profile: fixture.profile })
      );
      const iterator = first[Symbol.asyncIterator]();
      await iterator.return?.();

      const silent = await fixture.driver.run(
        runOptions({ profile: fixture.profile })
      );
      const silentIterator = silent[Symbol.asyncIterator]();
      const pendingNext = silentIterator.next();
      const pendingReturn = silentIterator.return?.();
      await Promise.all([pendingNext, pendingReturn]);

      const second = await fixture.driver.run(
        runOptions({ profile: fixture.profile })
      );
      const secondPartsPromise = collect(second);
      fixture.emitTextAndFinish("after-early-return");
      expect(
        await secondPartsPromise,
        "driver accepts a subsequent turn after early return() before or during next()"
      ).toContainEqual(
        expect.objectContaining({
          text: "after-early-return",
          type: "text-delta",
        })
      );
      await fixture.driver.close?.();
    });

    it("closes idempotently and terminates the child process", async () => {
      const fixture = createFixture();
      await fixture.driver.close?.();

      const stream = await fixture.driver.run(
        runOptions({ profile: fixture.profile })
      );
      const partsPromise = collect(stream);

      await fixture.driver.close?.();
      await fixture.driver.close?.();
      await partsPromise;

      expect(fixture.isChildKilled(), "child process terminated").toBe(true);
    });

    it("enforces host tool denial, live permit abort, and clean deferred interrupt", async () => {
      const fixture = createFixture();
      if (!fixture.invokeHostTool) {
        return;
      }

      const deniedExec = vi.fn(async () => "must-not-run");
      const permitAbort = new AbortController();
      let released = 0;
      let sawAbortInExecute = false;
      const enteredExecute = Promise.withResolvers<void>();
      const toolEvents: HarnessToolEvent[] = [];

      const stream = await fixture.driver.run(
        runOptions({
          onToolEvent: async (event) => {
            toolEvents.push(event);
          },
          permission: async (request) => {
            if (request.toolName === "blocked_tool") {
              return { behavior: "deny", message: "Blocked by policy" };
            }
            if (request.toolName === "abortable_tool") {
              return {
                behavior: "allow",
                release: () => {
                  released += 1;
                },
                signal: permitAbort.signal,
              };
            }
            return {
              behavior: "deny",
              deferred: true,
              interrupt: true,
              message: "Approval deferred",
            };
          },
          profile: fixture.profile,
          tools: {
            abortable_tool: tool({
              execute: async (_input, { abortSignal }) => {
                enteredExecute.resolve();
                await new Promise<void>((_resolve, reject) => {
                  if (abortSignal?.aborted) {
                    sawAbortInExecute = true;
                    reject(new Error("aborted"));
                    return;
                  }
                  abortSignal?.addEventListener(
                    "abort",
                    () => {
                      sawAbortInExecute = true;
                      reject(new Error("aborted"));
                    },
                    { once: true }
                  );
                });
                return "unreachable";
              },
              inputSchema: z.object({}),
            }),
            blocked_tool: tool({
              execute: deniedExec,
              inputSchema: z.object({}),
            }),
            deferred_tool: tool({
              execute: async () => "must-not-run-deferred",
              inputSchema: z.object({}),
            }),
          },
        })
      );
      const partsPromise = collect(stream);

      await fixture.invokeHostTool({
        input: {},
        toolCallId: "contract-denied",
        toolName: "blocked_tool",
      });
      await vi.waitFor(() =>
        expect(toolEvents, "denied host tool event emitted").toContainEqual(
          expect.objectContaining({
            outcome: "denied",
            reason: "Blocked by policy",
            toolCallId: "contract-denied",
            toolName: "blocked_tool",
          })
        )
      );
      expect(deniedExec, "denied tool never executes").not.toHaveBeenCalled();

      const abortableCall = Promise.resolve(
        fixture.invokeHostTool({
          input: {},
          toolCallId: "contract-abort",
          toolName: "abortable_tool",
        })
      );
      await enteredExecute.promise;
      permitAbort.abort(new Error("permit revoked"));
      await abortableCall;
      await vi.waitFor(() => expect(released, "permit released").toBe(1));
      expect(sawAbortInExecute, "permit abort reached execute").toBe(true);

      await fixture.invokeHostTool({
        input: {},
        toolCallId: "contract-defer",
        toolName: "deferred_tool",
      });
      fixture.finishDeferredTurn?.();

      const parts = (await partsPromise) as StreamPart[];
      expect(
        parts.filter((part) => part.type === "error" || part.type === "abort"),
        "deferred interrupt yields no error or abort part"
      ).toEqual([]);
      expect(
        toolEvents.filter(
          (event) =>
            event.toolCallId === "contract-defer" && event.outcome === "denied"
        ),
        "deferred interrupt emits no denied tool event"
      ).toEqual([]);
      await fixture.driver.close?.();
    });

    it("refuses a pre-aborted signal and rejects steering when no turn is active", async () => {
      const fixture = createFixture();
      await expect(
        fixture.driver.run(
          runOptions({
            profile: fixture.profile,
            signal: AbortSignal.abort(new Error("pre-aborted")),
          })
        ),
        "pre-aborted turn rejected"
      ).rejects.toThrow("pre-aborted");

      if (fixture.driver.capabilities.steering && fixture.driver.steer) {
        await expect(
          Promise.resolve().then(() => fixture.driver.steer?.("idle")),
          "idle steer before turn rejected"
        ).rejects.toThrow();
      }

      const stream = await fixture.driver.run(
        runOptions({ profile: fixture.profile })
      );
      const partsPromise = collect(stream);
      fixture.emitTextAndFinish("after-pre-abort");
      expect(await partsPromise, "driver remains usable").toContainEqual(
        expect.objectContaining({
          text: "after-pre-abort",
          type: "text-delta",
        })
      );

      if (fixture.driver.capabilities.steering && fixture.driver.steer) {
        await expect(
          Promise.resolve().then(() => fixture.driver.steer?.("after")),
          "idle steer after turn rejected"
        ).rejects.toThrow();
      }
      await fixture.driver.close?.();
    });

    it("decodes split UTF-8 frames and drains queued frames on clean process exit", async () => {
      if (
        !(
          createFixture().emitSplitUtf8AndFinish ||
          createFixture().emitTextFinishAndExit
        )
      ) {
        return;
      }

      const splitFixture = createFixture();
      if (splitFixture.emitSplitUtf8AndFinish) {
        const stream = await splitFixture.driver.run(
          runOptions({ profile: splitFixture.profile })
        );
        const partsPromise = collect(stream);
        splitFixture.emitSplitUtf8AndFinish("héllo 🚀");
        expect(await partsPromise, "split UTF-8 frame decoded").toContainEqual(
          expect.objectContaining({ text: "héllo 🚀", type: "text-delta" })
        );
        await splitFixture.driver.close?.();
      }

      const drainFixture = createFixture();
      if (drainFixture.emitTextFinishAndExit) {
        const stream = await drainFixture.driver.run(
          runOptions({ profile: drainFixture.profile })
        );
        const partsPromise = collect(stream);
        drainFixture.emitTextFinishAndExit("final drained");
        const parts = (await partsPromise) as StreamPart[];
        expect(parts, "queued delta delivered on exit").toContainEqual(
          expect.objectContaining({
            text: "final drained",
            type: "text-delta",
          })
        );
        expect(parts, "finish delivered on exit").toContainEqual(
          expect.objectContaining({ type: "finish" })
        );
        expect(parts, "no error part on clean exit").not.toContainEqual(
          expect.objectContaining({ type: "error" })
        );
        await drainFixture.driver.close?.();
      }
    });
  });
}
