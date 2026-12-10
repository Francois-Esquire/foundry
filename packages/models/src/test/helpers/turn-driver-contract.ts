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
  readonly emitLatePartAfterFinish: () => void;
  readonly emitTextAndFinish: (text: string) => void;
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

    it("emits no parts after the stream ends", async () => {
      const fixture = createFixture();
      const stream = await fixture.driver.run(
        runOptions({ profile: fixture.profile })
      );
      const iterator = stream[Symbol.asyncIterator]();
      const received: StreamPart[] = [];

      const drain = (async () => {
        for (;;) {
          const next = await iterator.next();
          if (next.done) {
            return;
          }
          received.push(next.value);
        }
      })();

      fixture.emitTextAndFinish("complete");
      await drain;
      const countAtEnd = received.length;

      fixture.emitLatePartAfterFinish();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(await iterator.next(), "ended iterator stays done").toEqual({
        done: true,
        value: undefined,
      });
      expect(received.length, "no late parts delivered").toBe(countAtEnd);
      expect(
        received
          .filter((part) => part.type === "text-delta")
          .map((part) => part.text),
        "only expected turn text emitted"
      ).toEqual(["complete"]);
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
