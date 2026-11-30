import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { step } from "~/authoring/builder";
import { run } from "~/authoring/run";
import { testEngine } from "./helpers/engine";
import { temporaryDirectory } from "./helpers/temporary";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("records a command a step runs under the Foundry root, where the engine given that directory recovers", async () => {
  const root = temporaryDirectory("marbles-root-");
  vi.stubEnv("FOUNDRY_ROOT", root);
  const spawned = join(root, "processes");
  const listing = step("listing").do(async () => {
    const { stdout } = await run.exec([
      "sh",
      "-c",
      'for i in $(seq 100); do [ -e "$0/$$.json" ] && break; sleep 0.05; done; ls "$0"; printf "%s" "$$"',
      spawned,
    ]);
    return stdout;
  });
  const engine = testEngine({
    collect: [listing],
    print: () => undefined,
    spawned,
  });
  await engine.start();
  try {
    const listed = String(await engine.run("listing", {})).split("\n");
    const pid = listed.at(-1);
    expect(listed.slice(0, -1)).toEqual([`${String(pid)}.json`]);
    await vi.waitFor(() => expect(readdirSync(spawned)).toEqual([]));
  } finally {
    await engine.dispose();
  }
});
