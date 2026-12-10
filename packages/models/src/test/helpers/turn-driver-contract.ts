import type {
  HarnessPermissionProfile,
  HarnessTurnDriver,
  StreamPart,
} from "@foundry/core/agents";
import { describe, expect, it } from "vitest";
import { collect, runOptions } from "./fake-app-server";

const ACTIVE_TURN_ERROR = /already has an active turn/;

export interface TurnDriverContractFixture {
  readonly driver: HarnessTurnDriver;
  readonly emitLatePartAfterFinish: (text: string) => void;
  readonly emitStderr: (text: string) => void;
  readonly emitTextAndFinish: (text: string) => void;
  readonly failProcess: () => void;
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
  });
}
