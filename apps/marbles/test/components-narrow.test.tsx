import { afterEach, expect, test } from "vitest";
import {
  DefinitionsBlock,
  TriggersBlock,
} from "../src/components/blocks/catalog";
import { SettingsBlock } from "../src/components/blocks/settings-panel";
import {
  type WorkspaceRow,
  WorkspacesPanel,
} from "../src/components/blocks/workspaces-panel";
import { Action } from "../src/components/ui/action";
import { flush, mount, unmount } from "./helpers/render";

afterEach(async () => {
  await unmount();
});

const ignore = () => undefined;
const SCROLL_MARK = /\s*▀$/;
const SPACES = /\s+/;
const NAMED_ROW = /^\[workflow\] \S/;
const NAME_TOUCHES_SOURCE = /\S\.fo/;
const TRIGGER_ROW = /^\[workflow\] \S+ running( \S.*)?$/;
const RAIL_ROW = /^› foundry( |$)/;
const LABEL_BEFORE_STATE = /^\S.* reloading$/;

function widths(from: number, to: number, step = 1): number[] {
  const all: number[] = [];
  for (let width = from; width <= to; width += step) {
    all.push(width);
  }
  return all;
}

function lines(frame: string): string[] {
  return frame.split("\n").map((line) => line.trimEnd());
}

function interior(frame: string): string[] {
  return lines(frame)
    .filter((line) => line.startsWith("│"))
    .map((line) => line.slice(1, line.lastIndexOf("│")).trim())
    .map((line) => line.replace(SCROLL_MARK, ""))
    .filter((line) => line !== "");
}

const settings = {
  label: "Dark",
  path: "~/.foundry/marbles/settings.json",
  theme: "dark" as const,
  themes: [],
};

test("the settings preview breaks between words, never inside one", async () => {
  for (const width of widths(14, 60, 2)) {
    const ui = await mount(
      <SettingsBlock onRail={ignore} onTheme={ignore} settings={settings} />,
      { height: 24, width }
    );
    const words = interior(ui.captureCharFrame()).flatMap((row) =>
      row.split(SPACES)
    );
    for (const word of ["Preview", "dreaming", "complete", "Theme:", "Dark"]) {
      expect(words, `width ${width}`).toContain(word);
    }
    for (const word of ["Picker", "Rail", "(wide", "terminals)"]) {
      expect(words, `width ${width}`).toContain(word);
    }
  }
}, 30_000);

interface Item {
  readonly id: string;
  readonly key: string;
  readonly kind: "workflow";
  readonly name: string;
  readonly selected: boolean;
  readonly selection: string;
}

const definition: Item & { readonly origin: string } = {
  id: "definition:docs",
  key: "docs",
  kind: "workflow",
  name: "update-documentation",
  origin: ".foundry/marbles/docs.ts:12",
  selected: false,
  selection: "docs",
};

test("a truncated definition keeps a space between its name and source", async () => {
  for (const width of widths(34, 80)) {
    const ui = await mount(
      <DefinitionsBlock
        active
        items={[definition]}
        onSelect={ignore}
        workspace="foundry"
      />,
      { height: 5, width }
    );
    const [row] = interior(ui.captureCharFrame());
    expect(row, `width ${width}`).toMatch(NAMED_ROW);
    expect(row, `width ${width}`).not.toMatch(NAME_TOUCHES_SOURCE);
  }
}, 30_000);

test("a truncated trigger keeps a space between its status and detail", async () => {
  const trigger = {
    ...definition,
    detail: "Watch src/**/*.ts for documentation changes.",
    status: { label: "running", tone: "info" as const },
  };
  for (const width of widths(34, 80)) {
    const ui = await mount(
      <TriggersBlock active items={[trigger]} onSelect={ignore} />,
      { height: 5, width }
    );
    const [row] = interior(ui.captureCharFrame());
    expect(row, `width ${width}`).toMatch(TRIGGER_ROW);
  }
}, 30_000);

const workspaces: readonly WorkspaceRow[] = [
  {
    config: ".foundry/marbles",
    id: "ws-foundry",
    label: "foundry",
    qualified: false,
    root: "/Users/sam/code/foundry",
    state: "ready",
  },
  {
    config: ".foundry/marbles",
    id: "ws-handbook",
    label: "handbook",
    qualified: false,
    root: "/Users/sam/code/handbook",
    state: "reloading",
  },
];

test("the rail shows the current workspace's whole name", async () => {
  for (const width of widths(18, 40)) {
    const ui = await mount(
      <WorkspacesPanel
        compact
        current="ws-foundry"
        onSelect={ignore}
        selected="ws-foundry"
        workspaces={workspaces}
      />,
      { height: 10, width }
    );
    const rows = interior(ui.captureCharFrame());
    expect(rows[0], `width ${width}`).toMatch(RAIL_ROW);
    expect(rows.join(" "), `width ${width}`).toContain("current ready");
  }
}, 30_000);

test("a truncated action keeps the gap before the text beside it", async () => {
  for (const width of widths(14, 50)) {
    const ui = await mount(
      <box flexDirection="row" gap={1}>
        <Action
          label="handbook/internal-tools/documentation ▾"
          onAction={ignore}
          truncate
          value="workspace"
        />
        <text flexShrink={0}>reloading</text>
      </box>,
      { height: 2, width }
    );
    const [row] = lines(ui.captureCharFrame());
    expect(row, `width ${width}`).toMatch(LABEL_BEFORE_STATE);
  }
}, 30_000);

test("a selected definition far down the list scrolls into view", async () => {
  const items = Array.from({ length: 40 }, (_, index) => ({
    ...definition,
    id: `definition:${index}`,
    key: `docs-${index}`,
    name: `docs-${index}`,
    selected: index === 35,
    selection: `docs-${index}`,
  }));
  const ui = await mount(
    <DefinitionsBlock
      active
      items={items}
      onSelect={ignore}
      selectedId="definition:35"
      workspace="foundry"
    />,
    { height: 8, width: 60 }
  );
  expect(ui.captureCharFrame()).toContain("› [workflow] docs-35 .foundry");
});

const resized = [
  [
    "definitions",
    () => (
      <DefinitionsBlock
        active
        items={[definition]}
        onSelect={ignore}
        workspace="foundry"
      />
    ),
  ],
  [
    "triggers",
    () => (
      <TriggersBlock
        active
        items={[
          {
            ...definition,
            detail: "Watch src/**/*.ts for documentation changes.",
            status: { label: "running", tone: "info" as const },
          },
        ]}
        onSelect={ignore}
      />
    ),
  ],
] as const;

async function fresh(
  render: () => ReturnType<(typeof resized)[number][1]>,
  width: number
) {
  const ui = await mount(render(), { height: 8, width });
  return ui.captureCharFrame();
}

test("a resized row looks the same as one first drawn at that size", async () => {
  for (const [name, render] of resized) {
    const narrow = await fresh(render, 36);
    const wide = await fresh(render, 100);
    const ui = await mount(render(), { height: 8, width: 100 });
    ui.resize(36, 8);
    await flush(ui);
    expect(ui.captureCharFrame(), `${name} narrowed`).toBe(narrow);
    ui.resize(100, 8);
    await flush(ui);
    expect(ui.captureCharFrame(), `${name} widened`).toBe(wide);
  }
}, 30_000);
