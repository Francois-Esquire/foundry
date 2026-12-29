import type { Renderable } from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import { sleep } from "bun";
import type { ReactNode } from "react";
import { act } from "react";

export type Rendered = Awaited<ReturnType<typeof testRender>>;

let current: Rendered | undefined;

export async function flush(ui: Rendered) {
  await act(async () => ui.flush());
  await act(async () => ui.flush());
}

export async function mount(
  node: ReactNode,
  { width = 120, height = 40 }: { width?: number; height?: number } = {}
): Promise<Rendered> {
  await unmount();
  current = await testRender(node, {
    exitOnCtrlC: false,
    height,
    kittyKeyboard: true,
    width,
  });
  await flush(current);
  return current;
}

export async function unmount() {
  await act(async () => {
    current?.renderer.destroy();
  });
  current = undefined;
}

export async function press(ui: Rendered, key: string) {
  await act(async () => {
    ui.mockInput.pressKey(key);
  });
  await flush(ui);
}

export async function click(ui: Rendered, id: string) {
  const target = ui.renderer.root.findDescendantById(id);
  if (!target) {
    throw new Error(`Missing ${id}`);
  }
  await act(async () => {
    await ui.mockMouse.click(target.x, target.y);
  });
  await flush(ui);
}

export async function ctrlC(ui: Rendered) {
  await act(async () => ui.mockInput.pressCtrlC());
  await flush(ui);
}

export async function frameWith(ui: Rendered, text: string): Promise<string> {
  const deadline = Date.now() + 3000;
  for (;;) {
    await flush(ui);
    const frame = ui.captureCharFrame();
    if (frame.includes(text) || Date.now() > deadline) {
      return frame;
    }
    await sleep(25);
  }
}

export function listedRows(ui: Rendered, prefix: string): string[] {
  const lines = ui.captureCharFrame().split("\n");
  const rows: Renderable[] = [];
  const visit = (node: Renderable) => {
    if (node.id.startsWith(`${prefix}:`)) {
      rows.push(node);
    }
    for (const child of node.getChildren()) {
      visit(child);
    }
  };
  visit(ui.renderer.root);
  return rows
    .toSorted((a, b) => a.y - b.y)
    .map((row) => (lines[row.y] ?? "").slice(row.x, row.x + row.width).trim());
}
