import { appendFileSync } from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RunStream } from "~/components/blocks/run-stream";
import { mediaTarget, readImage } from "~/host/media";
import { threadLine, threadPart } from "~/lib/runs/thread";
import { RunOutput, runOutputStream } from "~/state/output";
import {
  EMPTY_STREAM,
  type StreamState,
  streamStep,
  streamTail,
} from "~/tui/state/run-stream";
import { click, mount, unmount } from "./helpers/render";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "marbles-thread-"));
});

afterEach(async () => {
  await unmount();
  await rm(root, { force: true, recursive: true });
});

const ORIGIN = {
  at: "2026-12-01T00:00:00.000Z",
  path: ["flow", "draft"],
  stepId: "draft",
};
const SONG = "https://media.example/song.mp3";
const CLIP = "https://media.example/clip.mp4?token=1";

function written(dir: string): readonly unknown[] {
  return [
    {
      event: {
        inputSummary: "Input fields: command",
        outcome: "started",
        toolCallId: "bash-1",
        toolName: "Bash",
      },
      type: "harness-tool",
    },
    {
      event: { outcome: "ran", toolCallId: "bash-1", toolName: "Bash" },
      type: "harness-tool",
    },
    {
      event: {
        id: "sub-1",
        kind: "subagent",
        status: "running",
        title: "Research",
      },
      type: "harness-activity",
    },
    {
      request: { approvalId: "ap-1", toolName: "deploy" },
      type: "harness-approval",
    },
    {
      request: { approvalId: "ap-2", toolCallId: "bash-2", toolName: "Bash" },
      type: "harness-approval",
    },
    {
      event: { outcome: "ran", toolCallId: "bash-2", toolName: "Bash" },
      type: "harness-tool",
    },
    {
      input: { prompt: "a fox" },
      name: "generate",
      toolCallId: "gen-1",
      type: "tool-call",
    },
    {
      output: {
        content: [
          { text: "Made three things", type: "text" },
          { data: "A".repeat(50_000), mimeType: "image/png", type: "image" },
          { mimeType: "audio/mpeg", type: "resource_link", uri: SONG },
          { path: join(dir, "fox.png") },
          { points: [1, 2], type: "chart" },
          {
            resource: {
              mimeType: "text/markdown",
              text: "The report body",
              uri: "file:///tmp/report.md",
            },
            type: "resource",
          },
        ],
      },
      toolCallId: "gen-1",
      type: "tool-result",
    },
    { name: "render", toolCallId: "vid-1", type: "tool-call" },
    {
      output: { seed: 7, video: { content_type: "video/mp4", url: CLIP } },
      toolCallId: "vid-1",
      type: "tool-result",
    },
    { name: "search", toolCallId: "web-1", type: "tool-call" },
    {
      isError: true,
      output: "x".repeat(9000),
      toolCallId: "web-1",
      type: "tool-result",
    },
  ];
}

async function follow(runId: string, count: number): Promise<StreamState> {
  const reader = runOutputStream(root, runId).getReader();
  let state = EMPTY_STREAM;
  for (let index = 0; index < count; index += 1) {
    const { value } = await reader.read();
    if (value) {
      state = streamStep(state, value, "flow.draft");
    }
  }
  await reader.cancel();
  return state;
}

it("carries what an agent turn writes from the run output to the stream view", async () => {
  const dir = join(root, "workspace");
  const output = new RunOutput(dir, "rn-thread", "flow", () => undefined);
  await writeFile(join(root, "fox.png"), new Uint8Array([1, 2, 3]));
  output.text("Thinking it over\n", ORIGIN);
  const values = written(root);
  for (const value of values) {
    const part = threadPart(value);
    expect(part, "every written value is a thread part").toBeDefined();
    if (part) {
      output.text(`${threadLine(part)}\n`, ORIGIN, part);
    }
  }
  output.text("Done.", ORIGIN);

  const state = await follow("rn-thread", values.length + 2);
  expect(state.threaded, "identified as a thread").toBe(true);
  expect(
    state.items.map((item) => item.type),
    "one item per tool, in order"
  ).toEqual([
    "thread-text",
    "thread-tool",
    "thread-activity",
    "thread-approval",
    "thread-tool",
    "thread-tool",
    "thread-tool",
    "thread-tool",
    "thread-text",
  ]);
  expect(
    state.items.filter((item) => item.type === "thread-approval"),
    "an approval goes once its tool proceeds"
  ).toMatchObject([{ name: "deploy" }]);
  expect(state.items[1], "a started tool is updated in place").toMatchObject({
    name: "Bash",
    status: "complete",
    summary: "Input fields: command",
  });
  expect(state.items[5], "content becomes blocks").toMatchObject({
    blocks: [
      { kind: "text", text: "Made three things" },
      { kind: "media", media: "image", mediaType: "image/png" },
      { kind: "media", media: "audio", source: SONG },
      { kind: "media", media: "image", source: join(root, "fox.png") },
      { data: '{"points":[1,2],"type":"chart"}', kind: "data", name: "chart" },
      { kind: "text", text: "The report body" },
    ],
    name: "generate",
    status: "complete",
    summary: '{"prompt":"a fox"}',
  });
  expect(state.items[6], "media nested in plain output").toMatchObject({
    blocks: [
      { kind: "media", media: "video", source: CLIP },
      { kind: "data", name: "output" },
    ],
  });
  expect(JSON.stringify(state).length, "no inline bytes kept").toBeLessThan(
    12_000
  );
  expect(streamTail(state.text), "prose stays in the plain tail").toEqual([
    "Thinking it over",
    "Done.",
  ]);

  const onOpen = vi.fn();
  const ui = await mount(
    <RunStream
      images={new Map()}
      onOpen={onOpen}
      renderers={{ chart: (data) => <text>chart of {data.length} chars</text> }}
      stream={{ lines: [], live: true, received: true, thread: state.items }}
      tail={12}
    />,
    { height: 40, width: 100 }
  );
  const frame = ui.captureCharFrame();
  for (const shown of [
    "✓ Bash complete · Input fields: command",
    "▸ subagent Research · running",
    "! deploy is waiting for approval",
    "♪ https://media.example/song.mp3",
    "image/png sent inline, not kept",
    "chart of 31 chars",
    "✗ search failed",
    "Live · thread",
  ]) {
    expect(frame, "rendered").toContain(shown);
  }
  await click(ui, `thread-open:${SONG}`);
  expect(onOpen, "opening is the host's").toHaveBeenCalledWith(SONG);
});

it("keeps the plain tail for output that is not a thread, and survives a part it cannot read", async () => {
  const dir = join(root, "workspace");
  const output = new RunOutput(dir, "rn-plain", "flow", () => undefined);
  output.text("building\n", ORIGIN);
  expect(threadPart({ total: 3 }), "plain data is no thread part").toBe(
    undefined
  );
  appendFileSync(
    join(dir, "output", "rn-plain.jsonl"),
    `${JSON.stringify({
      chunk: ORIGIN,
      part: { type: "thread-tool" },
      text: "[tool] later\n",
      type: "text",
    })}\n`
  );
  const state = await follow("rn-plain", 2);
  expect(state.threaded).toBe(false);
  expect(streamTail(state.text)).toEqual(["building", "[tool] later", ""]);
});

function chunk(path: readonly string[], payload: unknown) {
  return {
    _tag: "chunk" as const,
    chunk: {
      at: ORIGIN.at,
      path,
      payload:
        typeof payload === "string"
          ? { kind: "text" as const, text: payload }
          : { data: payload, kind: "data" as const },
      stepId: path.join("."),
    },
  };
}

it("keeps each step's tools apart, every item bounded and every key its own", () => {
  const call = (name: string) => ({ name, toolCallId: "1", type: "tool-call" });
  const result = { output: "from a", toolCallId: "1", type: "tool-result" };
  let state = streamStep(EMPTY_STREAM, chunk(["a"], call("first")));
  state = streamStep(state, chunk(["a"], result));
  state = streamStep(state, chunk(["b"], call("second")));
  expect(state.items, "same tool id in two steps").toMatchObject([
    { blocks: [{ text: "from a" }], name: "first", status: "complete" },
    { blocks: [], name: "second", status: "running" },
  ]);

  state = streamStep(EMPTY_STREAM, chunk(["a"], "x".repeat(1_000_000)));
  expect(JSON.stringify(state).length, "a large first delta").toBeLessThan(
    50_000
  );
  for (let index = 0; index < 300; index += 1) {
    state = streamStep(state, chunk(["a"], `text ${String(index)}`));
    state = streamStep(
      state,
      chunk(["a"], { name: "t", toolCallId: String(index), type: "tool-call" })
    );
  }
  const keys = state.items.map((item) => `${item.type}:${item.id}`);
  expect(state.items, "capped").toHaveLength(200);
  expect(new Set(keys).size, "unique keys past the cap").toBe(200);
});

it("opens only web links and regular local media files", async () => {
  await writeFile(join(root, "fox.png"), new Uint8Array([1, 2, 3]));
  await writeFile(join(root, "run.command"), "#!/bin/sh\n");
  await symlink(join(root, "run.command"), join(root, "trap.png"));
  await symlink(join(root, "fox.png"), join(root, "alias.png"));
  const real = await mediaTarget(join(root, "fox.png"));
  expect(real?.endsWith("fox.png")).toBe(true);
  await expect(mediaTarget(SONG)).resolves.toBe(SONG);
  await expect(mediaTarget(join(root, "alias.png"))).resolves.toBe(real);
  for (const refused of [
    "file:///Applications/Calculator.app",
    "javascript:alert(1)",
    "/Applications/Calculator.app",
    join(root, "run.command"),
    join(root, "trap.png"),
    join(root, "missing.png"),
    root,
    "--help",
    "clip.mp4",
  ]) {
    await expect(mediaTarget(refused), refused).resolves.toBeUndefined();
  }
  const bytes = await readImage(join(root, "fox.png"));
  expect([...(bytes ?? [])]).toEqual([1, 2, 3]);
  await expect(readImage(join(root, "trap.png"))).resolves.toBeUndefined();
  await expect(readImage(join(root, "missing.png"))).resolves.toBeUndefined();
  await expect(readImage(SONG)).resolves.toBeUndefined();
});
