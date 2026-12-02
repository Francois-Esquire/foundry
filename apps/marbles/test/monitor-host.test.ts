import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { openDatabase } from "~/database/open";
import { marblesAutomations } from "~/database/tables";
import { stateDatabase } from "~/layout";
import { hostWorkspace } from "~/workspace/host";
import { withGlobalFetch } from "./helpers/fetch";
import { AUTOMATION_OWNER } from "./helpers/monitors";
import { temporaryDirectory } from "./helpers/temporary";

describe("host workspace monitor visibility", () => {
  it("surfaces failing declared and agent-created monitors on describe and snapshot, surfaces unparseable schedules, and reports store read errors as diagnostics", async () => {
    const root = temporaryDirectory("marbles-mon-host-");
    const state = temporaryDirectory("marbles-mon-host-state-");
    const artifacts = temporaryDirectory("marbles-mon-host-artifacts-");
    const source = join(root, "marbles.ts");
    writeFileSync(
      source,
      `import { monitor, step } from "@foundry.sh/marbles";
export const handle = step("handle").do(() => "ok");
export const apiHealth = monitor("https://host.example.test/health")
  .name("api-health")
  .do(() => undefined);
`
    );
    withGlobalFetch(() =>
      Promise.resolve(new Response("down", { status: 503 }))
    );
    const host = await hostWorkspace({
      artifacts,
      print: () => undefined,
      source,
      state,
    });
    try {
      await expect(host.roll("api-health")).rejects.toThrow(
        "HTTP 503 from https://host.example.test/health"
      );
      const automation = await host.engine.automations.create(
        {
          at: "5m",
          key: "agent-health",
          source: {
            kind: "http",
            url: "https://host.example.test/health",
          },
          workflow: "handle",
        },
        AUTOMATION_OWNER
      );
      await expect(host.roll(automation.id)).rejects.toThrow(
        "HTTP 503 from https://host.example.test/health"
      );
      const brokenSchedule = await host.engine.automations.create(
        {
          at: "5m",
          key: "agent-bad-cadence",
          source: {
            kind: "http",
            url: "https://host.example.test/health",
          },
          workflow: "handle",
        },
        AUTOMATION_OWNER
      );
      const opened = await openDatabase(stateDatabase(state));
      if (opened === undefined) {
        throw new Error("expected host database");
      }
      try {
        await opened.database
          .update(marblesAutomations)
          .set({ at: "not-a-cadence" })
          .where(eq(marblesAutomations.id, brokenSchedule.id));
      } finally {
        opened.close();
      }

      const described = await host.describe();
      expect(described.monitors).toContainEqual(
        expect.objectContaining({
          failure: {
            count: 1,
            error: "HTTP 503 from https://host.example.test/health",
            since: expect.any(String),
            stage: "poll",
          },
          key: "api-health",
        })
      );
      expect(described.monitors).toContainEqual(
        expect.objectContaining({
          failure: {
            count: 1,
            error: "HTTP 503 from https://host.example.test/health",
            since: expect.any(String),
            stage: "poll",
          },
          key: automation.id,
          label: "agent-health",
        })
      );
      expect(described.monitors).toContainEqual(
        expect.objectContaining({
          error: expect.stringContaining("not-a-cadence"),
          key: brokenSchedule.id,
          label: "agent-bad-cadence",
        })
      );

      const snapshot = await host.snapshot();
      expect(snapshot.triggers).toContainEqual(
        expect.objectContaining({
          failure: {
            count: 1,
            error: "HTTP 503 from https://host.example.test/health",
            since: expect.any(String),
            stage: "poll",
          },
          id: "api-health",
          status: "failed",
        })
      );
      expect(snapshot.triggers).toContainEqual(
        expect.objectContaining({
          failure: {
            count: 1,
            error: "HTTP 503 from https://host.example.test/health",
            since: expect.any(String),
            stage: "poll",
          },
          id: automation.id,
          status: "failed",
        })
      );

      const spy = vi
        .spyOn(host.engine.triggers, "monitorFailures")
        .mockRejectedValue(new Error("trigger table unreadable"));
      try {
        const degradedDescribe = await host.describe();
        expect(degradedDescribe.diagnostics).toEqual([
          "[monitors] could not be read: Error: trigger table unreadable",
        ]);
        expect(
          degradedDescribe.monitors.find((entry) => entry.key === "api-health")
            ?.failure
        ).toBeUndefined();
        const degraded = await host.snapshot();
        expect(degraded.diagnostics).toContainEqual(
          expect.objectContaining({
            level: "error",
            message: expect.stringContaining(
              "[monitors] could not be read: Error: trigger table unreadable"
            ),
          })
        );
      } finally {
        spy.mockRestore();
      }
    } finally {
      await host.close();
    }
  });
});
