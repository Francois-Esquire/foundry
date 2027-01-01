import { appendFileSync, readFileSync } from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sessions } from "@foundry/agents/session";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RunStream } from "~/components/blocks/run-stream";
import type { ThreadItem } from "~/components/blocks/thread";
import { DatabaseSessionStore } from "~/database/sessions";
import { readToolOutputs } from "~/database/tool-outputs";
import { mediaTarget, readImage } from "~/host/media";
import { threadBlocks, threadLine, threadPart } from "~/lib/runs/thread";
import { RunOutput, runOutputStream } from "~/storage/output";
import { useThreadContent } from "~/tui/hooks/use-thread-content";
import type { RunActions } from "~/tui/state/run-actions";
import {
  EMPTY_STREAM,
  type StreamState,
  streamStep,
  streamTail,
} from "~/tui/state/run-stream";
import { type TestMachine, testMachine } from "./helpers/records";
import { click, flush, mount, unmount } from "./helpers/render";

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

const OUTPUTS: Readonly<Record<string, unknown>> = {
  "gen-1": {
    content: [
      { text: "Made three things", type: "text" },
      { data: "AQID", mimeType: "image/png", type: "image" },
      { mimeType: "audio/mpeg", type: "resource_link", uri: SONG },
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
  "shot-1": { data: "A".repeat(50_000), mimeType: "image/png" },
  "vid-1": { seed: 7, video: { content_type: "video/mp4", url: CLIP } },
  "web-1": "x".repeat(9000),
};

const WRITTEN: readonly unknown[] = [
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
    input: { prompt: "a secret fox" },
    name: "generate",
    toolCallId: "gen-1",
    type: "tool-call",
  },
  { output: OUTPUTS["gen-1"], toolCallId: "gen-1", type: "tool-result" },
  { name: "render", toolCallId: "vid-1", type: "tool-call" },
  { output: OUTPUTS["vid-1"], toolCallId: "vid-1", type: "tool-result" },
  { name: "search", toolCallId: "web-1", type: "tool-call" },
  {
    isError: true,
    output: OUTPUTS["web-1"],
    toolCallId: "web-1",
    type: "tool-result",
  },
];

async function follow(runId: string, count: number): Promise<StreamState> {
  const reader = runOutputStream(root, runId).getReader();
  let state = EMPTY_STREAM;
  try {
    for (let index = 0; index < count; index += 1) {
      const { value } = await reader.read();
      if (value) {
        state = streamStep(state, value, "flow.draft");
      }
    }
  } finally {
    await reader.cancel();
  }
  return state;
}

async function storedSession(): Promise<TestMachine> {
  const machine = await testMachine();
  const sessions = new Sessions({
    store: new DatabaseSessionStore({
      database: machine.database.database,
      scope: "ws",
    }),
  });
  await sessions.createSession({ id: "s1" });
  await sessions.appendMessage({
    parts: Object.entries(OUTPUTS).map(([toolCallId, output]) => ({
      output,
      toolCallId,
      type: "tool_result" as const,
    })),
    role: "assistant",
    sessionId: "s1",
  });
  return machine;
}

it("keeps tool content out of the run output and shows it from the session", async () => {
  const output = new RunOutput(root, "rn-thread", "flow", () => undefined);
  output.text("Thinking it over\n", ORIGIN);
  for (const value of WRITTEN) {
    const part = threadPart(value);
    expect(part, "every written value is a thread part").toBeDefined();
    if (part) {
      output.text(
        `${threadLine(part)}\n`,
        ORIGIN,
        part.type === "thread-tool" ? { ...part, session: "s1" } : part
      );
    }
  }
  output.text("Done.", ORIGIN);
  const log = readFileSync(join(root, "output", "rn-thread.jsonl"), "utf8");
  for (const content of ["secret fox", "Made three things", SONG, "xxxx"]) {
    expect(log, "the run output holds no tool content").not.toContain(content);
  }

  const state = await follow("rn-thread", WRITTEN.length + 2);
  expect(state.threaded, "identified as a thread").toBe(true);
  expect(
    threadPart({
      output: undefined,
      reason: "blocked",
      status: "denied",
      toolCallId: "denied-sdk",
      type: "tool-result",
    }),
    "denied tool-result maps to denied thread-tool"
  ).toEqual({ id: "denied-sdk", status: "denied", type: "thread-tool" });
  expect(
    threadPart({
      event: {
        agentId: "a",
        harness: "codex",
        inputSummary: "rm",
        outcome: "denied",
        sessionId: "s1",
        toolCallId: "denied-cli",
        toolName: "shell",
      },
      type: "harness-tool",
    }),
    "denied harness-tool maps to denied thread-tool and preserves sessionId"
  ).toEqual({
    id: "denied-cli",
    name: "shell",
    session: "s1",
    status: "denied",
    summary: "rm",
    type: "thread-tool",
  });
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
  expect(state.items[5], "a pointer, not content").toEqual({
    call: "gen-1",
    id: "flow.draft:gen-1",
    name: "generate",
    session: "s1",
    status: "complete",
    summary: "Input fields: prompt",
    type: "thread-tool",
  });
  expect(streamTail(state.text), "prose stays in the plain tail").toEqual([
    "Thinking it over",
    "Done.",
  ]);

  const machine = await storedSession();
  const outputs = await readToolOutputs(machine.root, "ws", "s1", [
    "gen-1",
    "shot-1",
    "vid-1",
    "web-1",
    "bash-1",
  ]).finally(() => machine.close());
  expect(Object.keys(outputs).sort(), "what the session holds").toEqual([
    "gen-1",
    "shot-1",
    "vid-1",
    "web-1",
  ]);
  await expect(
    readToolOutputs(machine.root, "other", "s1", ["gen-1"]),
    "another workspace's session"
  ).resolves.toEqual({});
  const blocks = (id: string) => threadBlocks(outputs[id]);
  expect(blocks("gen-1"), "content becomes blocks").toMatchObject([
    { kind: "text", text: "Made three things" },
    { bytes: new Uint8Array([1, 2, 3]), kind: "media", media: "image" },
    { kind: "media", media: "audio", source: SONG },
    { data: '{"points":[1,2],"type":"chart"}', kind: "data", name: "chart" },
    { kind: "text", text: "The report body" },
  ]);
  expect(blocks("shot-1"), "inline bytes are media, never data").toMatchObject([
    { kind: "media", media: "image", mediaType: "image/png" },
  ]);
  expect(blocks("vid-1"), "media nested in plain output").toEqual([
    { kind: "media", media: "video", mediaType: "video/mp4", source: CLIP },
  ]);
  expect(
    threadBlocks({ content: Array.from({ length: 500 }, () => ({ a: 1 })) }),
    "bounded"
  ).toHaveLength(16);

  const onOpen = vi.fn();
  const ui = await mount(
    <RunStream
      content={
        new Map(
          Object.keys(outputs).map((id) => [`flow.draft:${id}`, blocks(id)])
        )
      }
      onOpen={onOpen}
      renderers={{ chart: (data) => <text>chart of {data.length} chars</text> }}
      stream={{ lines: [], live: true, received: true, thread: state.items }}
      tail={12}
    />,
    { height: 60, width: 100 }
  );
  const frame = ui.captureCharFrame();
  for (const shown of [
    "✓ Bash complete · Input fields: command",
    "▸ subagent Research · running",
    "! deploy is waiting for approval",
    "♪ https://media.example/song.mp3",
    "chart of 31 chars",
    "The report body",
    "✗ search failed",
    "Live · thread",
  ]) {
    expect(frame, "rendered").toContain(shown);
  }
  await click(ui, `thread-open:${SONG}`);
  expect(onOpen, "opening is the host's").toHaveBeenCalledWith(SONG);
});

function Probe({
  items,
  source,
}: {
  readonly items: readonly ThreadItem[];
  readonly source: NonNullable<RunActions["toolOutputs"]>;
}) {
  const content = useThreadContent("rn", items, true, source);
  return (
    <RunStream
      content={content}
      stream={{ lines: [], live: true, received: true, thread: items }}
      tail={12}
    />
  );
}

it("folds a run of tools to its latest, and reads the content of settled tools only, again until the session has it", async () => {
  const source = vi
    .fn((_session: string, calls: readonly string[]) =>
      Promise.resolve<Record<string, unknown>>(
        Object.fromEntries(calls.map((call) => [call, `out ${call}`]))
      )
    )
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(new Error("busy"));
  const tool = (
    call: string,
    status: "running" | "complete" | "denied"
  ): ThreadItem => ({
    call,
    id: `a:${call}`,
    session: "s1",
    status,
    type: "thread-tool",
  });
  const ui = await mount(
    <Probe
      items={[tool("1", "complete"), tool("2", "running"), tool("3", "denied")]}
      source={source}
    />
  );
  expect(ui.captureCharFrame(), "only the latest of a run of tools").toContain(
    "▸ 3 tool calls"
  );
  expect(ui.captureCharFrame()).not.toContain("✓ 1");
  await click(ui, "thread-tools:a:1");
  await vi.waitFor(
    async () => {
      await flush(ui);
      expect(ui.captureCharFrame()).toContain("out 1");
    },
    { timeout: 8000 }
  );
  expect(ui.captureCharFrame(), "open, it shows them all").toContain(
    "▾ 3 tool calls"
  );
  await click(ui, "thread-tools:a:1");
  expect(ui.captureCharFrame(), "and closes again").not.toContain("out 1");
  expect(source.mock.calls).toEqual([
    ["s1", ["1"]],
    ["s1", ["1"]],
    ["s1", ["1"]],
  ]);
}, 10_000);

it("keeps the plain tail for output that is not a thread, and survives a part it cannot read", async () => {
  const output = new RunOutput(root, "rn-plain", "flow", () => undefined);
  output.text("building\n", ORIGIN);
  expect(threadPart({ total: 3 }), "plain data is no thread part").toBe(
    undefined
  );
  appendFileSync(
    join(root, "output", "rn-plain.jsonl"),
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
    { id: "a:1", name: "first", status: "complete" },
    { id: "b:1", name: "second", status: "running" },
  ]);

  const cliStream = streamStep(
    EMPTY_STREAM,
    chunk(["cli"], {
      event: {
        inputSummary: "Input fields: command",
        outcome: "started",
        sessionId: "sess-cli-1",
        toolCallId: "cmd-1",
        toolName: "Bash",
      },
      type: "harness-tool",
    })
  );
  expect(
    cliStream.items,
    "CLI harness-tool stream item preserves session pointer"
  ).toEqual([
    {
      call: "cmd-1",
      id: "cli:cmd-1",
      name: "Bash",
      session: "sess-cli-1",
      status: "running",
      summary: "Input fields: command",
      type: "thread-tool",
    },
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
