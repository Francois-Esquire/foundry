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

test("the command menu isolates input, opens a run and respects workspace changes", async () => {
  const script = `
    import assert from "node:assert/strict";
    import { createTestRenderer } from "@opentui/core/testing";
    import { Dashboard } from "./stories/next/control-room/room.stories";
    const ui = await createTestRenderer({ width: 80, height: 24, kittyKeyboard: true });
    const { renderer, mockInput } = ui;
    async function press(key, modifiers) {
      mockInput.pressKey(key, modifiers);
      await Bun.sleep(0);
      await ui.renderOnce();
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
      renderer.root.add(await Dashboard.render(renderer));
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
      await see("Current job");
      await see("Waiting for permission");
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
}, 30_000);
