import { act } from "react";
import { afterEach, expect, test } from "vitest";
import {
  briefingGeometry,
  lineupFrom,
} from "../src/components/layouts/briefing";
import type { Picks } from "../src/model/rail";
import { AppView } from "../src/views/app";
import { BriefingView } from "../src/views/briefing";
import { context, threads } from "../stories/fixtures/threads";
import { fakeRun } from "./helpers/fake-run";
import { capture, frameWith, mount, press, unmount } from "./helpers/render";

const TALL = { height: 44, width: 120 };

const started: Picks[] = [];

function start(picks: Picks) {
  started.push(picks);
}

function briefing() {
  return { node: <BriefingView context={context} onStart={start} /> };
}

afterEach(async () => {
  started.length = 0;
  await unmount();
});

test("the menu lines up every character with the loadout and the toolkit", async () => {
  const frame = await capture(await mount(briefing().node, TALL));

  expect(frame).toContain("GET STARTED");
  expect(frame).toContain("SMITH");
  expect(frame).toContain("WELDER");
  expect(frame).toContain("CASTER");
  expect(frame).not.toContain("AUTOMATON");
  expect(frame).toContain("◂ 1/10 ▸");
  expect(frame).toContain("SONNET");
  expect(frame).toContain("01 task-notes");
  expect(frame).toContain("←/→  Character");
  expect(frame).toContain("↑/↓  Move");
  expect(frame).toContain("↵  Start mission");
});

test("Left and Right change the choice, Up and Down move between them, and Enter starts", async () => {
  const { node } = briefing();
  const ui = await mount(node, TALL);

  await press(ui, "ARROW_RIGHT");
  expect(await capture(ui)).toContain("◂ 2/10 ▸");
  await press(ui, "ARROW_LEFT");
  await press(ui, "ARROW_LEFT");
  expect(await capture(ui)).toContain("◂ 10/10 ▸");
  await press(ui, "ARROW_DOWN");
  expect(await capture(ui)).toContain("←/→  Model");
  await press(ui, "ARROW_RIGHT");
  expect(await capture(ui)).toContain("▶ OPUS");
  await press(ui, "TAB");
  await press(ui, "ARROW_RIGHT");
  expect(await capture(ui)).toContain("▶ ▮▮▮");
  await press(ui, "ARROW_LEFT");
  await press(ui, "ARROW_LEFT");
  expect(await capture(ui)).toContain("▶ ▮▯▯");
  await press(ui, "ARROW_UP");
  await press(ui, "ARROW_UP");
  expect(await capture(ui)).toContain("←/→  Character");
  expect(started).toEqual([]);

  await press(ui, "RETURN");
  expect(started).toEqual([{ avatar: 9, effort: "low", model: "opus" }]);
});

test("clicking a character picks it", async () => {
  const ui = await mount(briefing().node, TALL);

  await act(async () => {
    await ui.mockMouse.click(50, 12);
  });
  await press(ui, "RETURN");

  expect(started).toEqual([{ avatar: 1, effort: "medium", model: "sonnet" }]);
});

test("a narrow screen shows only the chosen character", async () => {
  const ui = await mount(briefing().node, { height: 30, width: 60 });

  expect(await capture(ui)).toContain("SMITH");
  expect(await capture(ui)).not.toContain("WELDER");
  await press(ui, "ARROW_RIGHT");
  expect(await capture(ui)).toContain("WELDER");
  expect(await capture(ui)).toContain("◂ 2/10 ▸");
});

test("the geometry picks the biggest line-up that fits, then one character, then drops the extras", () => {
  const at = (width: number, height: number) =>
    briefingGeometry({ height, width }, 3, 2);

  expect(at(200, 60)).toMatchObject({ portrait: "grand", visible: 3 });
  expect(at(120, 44)).toMatchObject({
    block: 110,
    card: 36,
    header: true,
    portrait: "large",
    stacked: false,
    toolkit: true,
    visible: 3,
  });
  expect(at(100, 30)).toMatchObject({ portrait: "medium", visible: 3 });
  expect(at(80, 24)).toMatchObject({
    header: true,
    portrait: "small",
    visible: 3,
  });
  expect(at(60, 24)).toMatchObject({
    header: false,
    portrait: "medium",
    stacked: true,
    visible: 2,
  });
  expect(at(40, 20)).toMatchObject({
    header: false,
    toolkit: false,
    visible: 1,
  });
});

test("the menu fits the screen at every size without spilling", async () => {
  for (const [width, height] of [
    [200, 60],
    [160, 50],
    [120, 44],
    [100, 30],
    [80, 24],
    [60, 24],
    [40, 20],
  ] as const) {
    const ui = await mount(briefing().node, { height, width });
    const lines = (await capture(ui)).trimEnd().split("\n");

    expect(lines.length).toBeLessThanOrEqual(height);
    expect(lines.at(-1)).toContain("←/→  Character");
    expect(await capture(ui)).toContain("SMITH");
    expect(await capture(ui)).toContain("SONNET");
    await unmount();
  }
});

test("the app opens on the menu and carries the picks into the mission", async () => {
  const fake = fakeRun(threads.done);
  const ui = await mount(
    <AppView context={context} equip={fake.equip} />,
    TALL
  );

  expect(await capture(ui)).toContain("GET STARTED");
  await press(ui, "ARROW_RIGHT");
  await press(ui, "ARROW_DOWN");
  await press(ui, "ARROW_RIGHT");
  await press(ui, "RETURN");

  const frame = await frameWith(ui, "VITALS");
  expect(frame).not.toContain("GET STARTED");
  expect(frame).toContain("WELDER");
  expect(frame).toContain("OPUS");
  expect(frame).toContain("locked");
  expect(fake.goals).toEqual([]);
  expect(fake.loadouts).toEqual([{ effort: "medium", model: "opus" }]);
});

test("a long cast shows as many as fit and slides to keep the choice in view", () => {
  expect(briefingGeometry({ height: 44, width: 120 }, 9, 2)).toMatchObject({
    portrait: "large",
    visible: 3,
  });
  expect(briefingGeometry({ height: 60, width: 240 }, 9, 2).visible).toBe(4);
  expect(lineupFrom(0, 3, 9)).toBe(0);
  expect(lineupFrom(4, 3, 9)).toBe(3);
  expect(lineupFrom(8, 3, 9)).toBe(6);
  expect(lineupFrom(1, 5, 3)).toBe(0);
});
