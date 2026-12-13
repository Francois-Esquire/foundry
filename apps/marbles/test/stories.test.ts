import { fileURLToPath } from "node:url";
import { BoxRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { spawn } from "bun";
import { act } from "react";
import { describe, expect, test } from "vitest";
import { Dashboard } from "../stories/views/control-room.stories";
import { Ready } from "../stories/views/splash.stories";
import {
  loadStoryCatalog,
  runStoryPlay,
  sweepStoryCatalog,
} from "./helpers/stories";
import { frameToAnsi, frameToSvg } from "./helpers/terminal-capture";

const ANSI_ESC = "\u001b";
const SGR_BODY_RE = /^\[[0-9;]+m/;
const HEX_COLOR_RE = /#[0-9a-f]{6}/;
const PRESS_ENTER_RE = /Press Enter to enter/;
const catalog = loadStoryCatalog();
const playStories = catalog.groups.flatMap((group) =>
  group.stories
    .filter((item) => typeof item.play === "function")
    .map((item) => ({ group, story: item }))
);

test("every story renders, settles replays, and releases key listeners", async () => {
  expect(catalog.files.length).toBeGreaterThan(0);
  expect(catalog.groups.length).toBe(catalog.files.length);

  const result = await sweepStoryCatalog(catalog.groups);
  expect(result.storyCount).toBeGreaterThan(0);
  expect(result.replayedCount).toBeGreaterThan(0);
  expect(result.failures).toEqual([]);
  expect(result.warnings).toEqual([]);
}, 120_000);

test("mounting and restarting the splash story preserves the workshop", async () => {
  const globalEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = globalEnv.IS_REACT_ACT_ENVIRONMENT;
  globalEnv.IS_REACT_ACT_ENVIRONMENT = true;

  const ui = await createTestRenderer({ height: 24, width: 80 });
  const { renderer } = ui;
  const canvas = new BoxRenderable(renderer, { height: "100%", width: "100%" });
  renderer.root.add(canvas);
  const sidebar = new BoxRenderable(renderer, {});
  renderer.root.add(sidebar);
  const initialListeners = renderer.keyInput.listenerCount("keypress");

  try {
    for (let visit = 0; visit < 2; visit += 1) {
      let mounted: Awaited<ReturnType<typeof Ready.render>> | undefined;
      await act(async () => {
        mounted = await Ready.render(renderer);
      });
      expect(
        renderer.root.getChildren(),
        "workshop stays mounted in order"
      ).toEqual([canvas, sidebar]);
      await act(async () => {
        if (mounted) {
          canvas.add(mounted);
        }
        await ui.renderOnce();
      });
      expect(ui.captureCharFrame()).toMatch(PRESS_ENTER_RE);
      await act(async () => {
        if (mounted) {
          canvas.remove(mounted);
          mounted.destroyRecursively();
        }
      });
      expect(renderer.keyInput.listenerCount("keypress")).toBe(
        initialListeners
      );
    }

    let stale: Awaited<ReturnType<typeof Ready.render>> | undefined;
    let current: Awaited<ReturnType<typeof Ready.render>> | undefined;
    await act(async () => {
      stale = await Ready.render(renderer);
      current = await Ready.render(renderer);
      if (current) {
        canvas.add(current);
      }
      stale?.destroyRecursively();
      await ui.renderOnce();
    });
    expect(ui.captureCharFrame()).toMatch(PRESS_ENTER_RE);
    expect(renderer.keyInput.listenerCount("keypress")).toBe(
      initialListeners + 1
    );
  } finally {
    await act(async () => {
      renderer.destroy();
    });
    globalEnv.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});

test("raw Bun Textbook CLI registry discovers every story file", async () => {
  const script = `
    import assert from "node:assert/strict";
    import { Glob } from "bun";
    import { buildRegistry } from "textbook-sh";

    const pattern = "stories/**/*.stories.tsx";
    const files = [...new Glob(pattern).scanSync(".")];
    const warnings = [];
    console.warn = (...parts) => warnings.push(parts.join(" "));
    console.error = (...parts) => warnings.push(parts.join(" "));
    const registry = await buildRegistry({ pattern });
    assert.deepEqual(warnings, [], "every story file loads without warnings");
    assert.equal(registry.groups.length, files.length, "one group per story file");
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

describe("story play scenarios", () => {
  test("catalog defines interactive play scenarios", () => {
    expect(playStories.length).toBeGreaterThan(0);
  });

  for (const { group, story } of playStories) {
    test(`${group.title} / ${story.name}`, async () => {
      await runStoryPlay(story);
    }, 30_000);
  }
});

test("visual capture renders deterministic styled SVG and ANSI frames", async () => {
  await runStoryPlay(
    { ...Dashboard, play: undefined },
    {
      async afterMount(ctx) {
        const spans = ctx.spans();
        const svgFirst = frameToSvg(spans, { title: "Control Room" });
        const svgSecond = frameToSvg(spans, { title: "Control Room" });
        const ansi = frameToAnsi(spans);
        const sgrSegments = ansi
          .split(ANSI_ESC)
          .slice(1)
          .filter((segment) => SGR_BODY_RE.test(segment));

        expect(svgFirst).toBe(svgSecond);
        expect(svgFirst).toContain("<svg");
        expect(svgFirst).toContain("<title>Control Room</title>");
        expect(svgFirst).toContain("<rect");
        expect(svgFirst).toContain("<text");
        expect(svgFirst).toMatch(HEX_COLOR_RE);
        expect(sgrSegments.length).toBeGreaterThan(0);
        expect(ansi).toContain("Activity");
        expect(ansi).toContain("In progress");
      },
    }
  );
});
