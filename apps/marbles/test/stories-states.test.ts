import { fileURLToPath } from "node:url";
import { spawn } from "bun";
import { describe, expect, test } from "vitest";
import { mountedReplays } from "../stories/views/replay-keys";

test("every replayed story reaches the state it describes", async () => {
  const script = `
    import assert from "node:assert/strict";
    import { BoxRenderable } from "@opentui/core";
    import { createTestRenderer } from "@opentui/core/testing";
    import { buildRegistry } from "textbook-sh";

    const registry = await buildRegistry({ pattern: "stories/**/*.stories.tsx" });
    const { ${mountedReplays.name}: mountedReplays } = await import(
      "./stories/views/replay-keys.tsx"
    );
    const ui = await createTestRenderer({ height: 50, width: 170 });
    const { renderer } = ui;
    const canvas = new BoxRenderable(renderer, { width: "100%", height: "100%" });
    renderer.root.add(canvas);
    const failures = [];
    let replayed = 0;

    async function settle(deadline) {
      for (;;) {
        await ui.renderOnce();
        const frame = ui.captureCharFrame();
        const replays = mountedReplays();
        const reached = replays.every(
          (replay) => replay.done && frame.includes(replay.shows)
        );
        if (reached || Date.now() > deadline) {
          return { frame, replays };
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }

    try {
      for (const group of registry.groups) {
        for (const story of group.stories) {
          const name = group.title + " / " + story.name;
          const mounted = await story.render(renderer);
          canvas.add(mounted);
          if (mountedReplays().length > 0) {
            replayed += 1;
            const { frame, replays } = await settle(Date.now() + 3000);
            for (const replay of replays) {
              if (!replay.done) {
                failures.push(name + ": the replay did not finish");
              } else if (!frame.includes(replay.shows)) {
                failures.push(name + ": the frame does not show " + JSON.stringify(replay.shows));
              }
            }
          }
          canvas.remove(mounted);
          mounted.destroyRecursively();
          if (mountedReplays().length > 0) {
            failures.push(name + ": the replay stayed mounted");
          }
        }
      }
    } finally {
      renderer.destroy();
    }

    assert.ok(replayed > 0, "some story replays keys");
    assert.deepEqual(failures, []);
    process.exit(0);
  `;
  const child = spawn([process.execPath, "--no-env-file", "-e", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    stderr: "pipe",
    stdout: "ignore",
  });
  const [exit, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  expect(exit, stderr).toBe(0);
}, 180_000);

describe("stories catalog", () => {
  test("mounting and restarting the splash story preserves the workshop", async () => {
    const script = `
    import assert from "node:assert/strict";
    import { BoxRenderable } from "@opentui/core";
    import { createTestRenderer } from "@opentui/core/testing";
    import { Ready } from "./stories/views/splash.stories";

    const ui = await createTestRenderer({ height: 24, width: 80 });
    const { renderer } = ui;
    const canvas = new BoxRenderable(renderer, { width: "100%", height: "100%" });
    renderer.root.add(canvas);
    const sidebar = new BoxRenderable(renderer);
    renderer.root.add(sidebar);
    const initialListeners = renderer.keyInput.listenerCount("keypress");

    try {
      for (let visit = 0; visit < 2; visit += 1) {
        const story = await Ready.render(renderer);
        assert.deepEqual(renderer.root.getChildren(), [canvas, sidebar], "workshop stays mounted in order");
        canvas.add(story);
        await ui.renderOnce();
        assert.match(ui.captureCharFrame(), /Press Enter to enter/);
        canvas.remove(story);
        story.destroyRecursively();
        assert.equal(renderer.keyInput.listenerCount("keypress"), initialListeners);
      }

      const stale = await Ready.render(renderer);
      const current = await Ready.render(renderer);
      canvas.add(current);
      stale.destroyRecursively();
      await ui.renderOnce();
      assert.match(ui.captureCharFrame(), /Press Enter to enter/);
      assert.equal(renderer.keyInput.listenerCount("keypress"), initialListeners + 1);
    } finally {
      renderer.destroy();
    }
  `;
    const child = spawn([process.execPath, "--no-env-file", "-e", script], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      stderr: "pipe",
      stdout: "ignore",
    });
    const [exit, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);
    expect(exit, stderr).toBe(0);
  });
});

async function controlRoom(
  story: "Dashboard" | "QueueBoard",
  width: number,
  height: number,
  scenario: string
) {
  const script = `
    import assert from "node:assert/strict";
    import { createTestRenderer } from "@opentui/core/testing";
    import { ${story} } from "./stories/next/control-room/room.stories";
    const ui = await createTestRenderer({ width: ${width}, height: ${height}, kittyKeyboard: true });
    const { renderer, mockInput } = ui;
    async function press(key, modifiers) {
      mockInput.pressKey(key, modifiers);
      await Bun.sleep(0);
      await ui.renderOnce();
    }
    async function keys(...names) {
      for(const name of names) await press(name);
    }
    async function see(text) {
      const deadline = Date.now() + 2000;
      do {
        await ui.renderOnce();
        const frame = ui.captureCharFrame();
        if (frame.includes(text)) return frame;
        await Bun.sleep(10);
      } while(Date.now() < deadline);
      assert.fail("Missing " + text + " in " + ui.captureCharFrame());
    }
    try {
      renderer.root.add(await ${story}.render(renderer));
      ${scenario}
    } finally {
      renderer.destroy();
    }
  `;
  const child = spawn([process.execPath, "--no-env-file", "-e", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    stderr: "pipe",
    stdout: "ignore",
  });
  const [exit, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  expect(exit, stderr).toBe(0);
}

test("the command menu isolates input, opens a run and respects workspace changes", async () => {
  await controlRoom(
    "Dashboard",
    80,
    24,
    `
      await see("Review permission");
      await press("RETURN");
      const before = await see("1 Approve once");
      await press("k", { super: true });
      await see("Search pages");
      for (const key of "w1qz") await press(key);
      await see("No matches");
      await press("ESCAPE");
      assert.equal(await see("1 Approve once"), before, "typing did not operate the feed");

      await press("k", { ctrl: true });
      await see("Search pages");
      for (const key of "doc") await press(key);
      await see("Space Peek");
      await press(" ");
      await see("Audits CLI docs");
      await press("ARROW_DOWN");
      await see("Workspace agents");
      await press("ARROW_DOWN");
      await see("cli-flags.diff · Artifact");
      await press("ESCAPE");
      const results = await see("Space Peek");
      assert.ok(results.includes("› Artifact"), "Esc kept the selected resource");
      await press(" ");
      await see("Space Back");
      await press(" ");
      await see("Space Peek");
      for (const key of "s refresh") await press(key);
      await see("› docs refresh");
      await press("ESCAPE");
      assert.equal(await see("1 Approve once"), before, "preview left the approval untouched");

      await press("/");
      await see("Search pages");
      for (const key of "r-214") await press(key);
      await see("CLI reference");
      await press(" ");
      await see("CLI reference · Run");
      await press("RETURN");
      await see("Push needs tests and review");
      const active = await see("Test examples · Verifier");
      assert.ok(active.includes("│  ◉ Test examples"), "test step uses the second track");
      assert.ok(active.includes("│  ◆ Review diff"), "review step shares the second track");
      assert.ok(active.includes("○    Push"), "push returns to the main track");
      await press("RETURN");
      await see("Steer Verifier");
      await press("s");
      for (const key of "w1q/p") await press(key);
      await see("w1q/p");
      await press("ESCAPE");
      await press("ARROW_RIGHT");
      const decision = await see("1 Approve once");
      assert.ok(!decision.includes("w1q/p"), "draft stayed with the Verifier");
      await press("d");
      await see("Select a registered workspace");
      await press("1");
      await see("Still waiting for Test examples");
      await press("ARROW_LEFT");
      await see("w1q/p");
      await press("s");
      await press("RETURN");
      const sent = await see("You · steering");
      assert.ok(sent.includes("w1q/p"), "submitted draft went to the Verifier");
      await press("p");
      await see("Verification complete");
      await press("ESCAPE");
      await see("Push is running");
      await press("r");
      const completed = await see("R-207");
      assert.ok(completed.includes("│  ● Test examples"), "finished tests stay on the second track");
      assert.ok(completed.includes("│  ● Review diff"), "finished review stays beside tests");
      await press("RETURN");
      const history = await see("Verification complete");
      assert.ok(!history.includes("You · steering"), "other run has its own thread");
      assert.ok(!history.includes("Give guidance"), "completed turns are read-only");
      await press("ESCAPE");
      await press("r");
      await see("Push is running");
      await press("ESCAPE");
      await see("Approved once");
      await press("w");
      await press("ARROW_DOWN");
      await press("RETURN");
      await see("spyglass ▾");
      await press("/");
      await see("Search pages");
      for (const key of "r-214") await press(key);
      await see("No matches");
      await press("ESCAPE");
      ui.resize(36, 12);
      await press("/");
      await see("Search…");
      await press("ARROW_UP");
      await press("RETURN");
      await see("Keyboard hints");
  `
  );
}, 30_000);

test("Work keeps the selected run while verification finishes before review", async () => {
  await controlRoom(
    "QueueBoard",
    44,
    22,
    `
      await see("Cache isolation");
      await keys("ARROW_DOWN", "ARROW_DOWN");
      await see("Open run");
      await press("RETURN");
      const compact = await see("Push needs tests and review");
      assert.ok(compact.includes("│  ◉ Test examples") && compact.includes("│  ◆ Review diff"), "compact map keeps both checks on the same track");
      await press("RETURN");
      await see("Give guidance");
      await press("p");
      await see("Verification complete");
      await press("ESCAPE");
      await see("Push needs review");
      await keys("ARROW_DOWN", "RETURN");
      await see("1 Approve once");
      ui.resize(36, 10);
      await see("Review diff");
      const small = await see("From Write diff");
      assert.ok(!small.includes("1 Approve once"), "decision is below the fold");
      await press("1");
      ui.resize(44, 22);
      await see("1 Approve once");
      await press("2");
      await see("On hold");
      await press("ARROW_RIGHT");
      await see("Waiting for review");
      await keys("ARROW_LEFT", "1");
      await see("Approved once");
      await press("ARROW_RIGHT");
      await see("Operator is pushing");
      await press("ESCAPE");
      await see("Push is running");
      await press("ESCAPE");
      const queue = await see("Current job");
      assert.ok(queue.includes("› CLI reference"), "return restores the queue selection");
  `
  );
}, 30_000);

test("a declined feed request stays closed when revisiting a run through history", async () => {
  await controlRoom(
    "Dashboard",
    88,
    27,
    `
    await see("Review permission");
    await keys("RETURN","2");
    await see("Declined");
    await keys("/",..."r-207","RETURN");
    await see("Both checks passed before the push");
    await keys("r","ARROW_DOWN","RETURN","1");
    const review = await see("Permission to push docs/cli was declined");
    assert.ok(!review.includes("Approve once"),"the resolved request has no approval action");
    await press("ARROW_RIGHT");
    await see("Push blocked by the declined review");
  `
  );
}, 30_000);
