#!/usr/bin/env bun
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import type { HarnessSession } from "@foundry/agents/harness";
import { RunScopes } from "~/lib/runs/scope";
import { HarnessActivities } from "~/lib/sandbox/activities";

const marker = process.env.MARBLES_TEST_STANDIN ?? "";
let standinActivities: HarnessActivities | undefined;
let recordedRun = false;
const { load } = HarnessActivities.prototype;
HarnessActivities.prototype.load = async function (this: HarnessActivities) {
  await load.call(this);
  if (marker === "" || existsSync(marker)) {
    return;
  }
  standinActivities = this;
  writeFileSync(marker, String(process.pid));
  const session = {
    capabilities: { interruption: true, steering: false },
    close: async () => undefined,
    generate() {
      throw new Error("unused");
    },
    interrupt: async () => undefined,
    route: { id: "test", provider: "test" },
    sessionId: "session",
    steer() {
      throw new Error("unused");
    },
    stopActivity: async () => {
      appendFileSync(`${marker}.log`, `stop ${String(process.pid)}\n`);
    },
    stream() {
      throw new Error("unused");
    },
  } as unknown as HarnessSession;
  this.attach("session", session);
};
const { open } = RunScopes.prototype;
RunScopes.prototype.open = async function (
  this: RunScopes,
  id,
  cwd,
  host,
  build,
  resolutions
) {
  const step = await open.call(this, id, cwd, host, build, resolutions);
  if (standinActivities !== undefined && !recordedRun) {
    recordedRun = true;
    await standinActivities.record(
      {
        actions: ["stop"],
        agentId: "test",
        command: "tail -f build.log",
        harness: "test",
        id: "activity",
        kind: "task",
        lifetime: "session",
        revision: 1,
        sessionId: "session",
        startedAt: 1_700_000_000_000,
        status: "running",
        stop: { available: true },
        title: "test",
      } as never,
      { definition: "hold1", path: ["hold1"], runId: id } as never
    );
  }
  return step;
};
await import("~/process/generation");
