import type { ChannelMessage } from "@foundry/workflows/channels";
import { run, step } from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { describe, expect, it } from "vitest";
import { createEngine } from "~/create";
import {
  appendStream,
  STREAM_TAIL_LINES,
  streamDelta,
  streamTail,
} from "~/tui/state/run-stream";

describe("stream", () => {
  it("streams text and data from a step body to run subscribers", async () => {
    const counting = step("counting").do(async () => {
      run.stream.write("one ");
      await run.stream.pipe(
        (async function* () {
          yield "two ";
          yield { done: true };
        })()
      );
      return "counted";
    });
    const engine = createEngine({
      catalog: Catalog.collect([counting]),
      print: () => undefined,
      root: process.cwd(),
      workspaceId: "ws",
    });

    await engine.start();
    const launched = await engine.launch<string>("counting", {});
    const stream = engine.stream(launched.id);
    if (!stream) {
      throw new Error("expected a live run stream");
    }
    const messages: ChannelMessage[] = [];
    const reading = (async () => {
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          return;
        }
        messages.push(value);
        if (value._tag === "event" && value.event._tag === "step.complete") {
          await reader.cancel();
          return;
        }
      }
    })();
    await expect(launched.result).resolves.toBe("counted");
    await reading;
    expect(engine.stream(launched.id)).toBeUndefined();
    await engine.stop();

    const chunks = messages.flatMap((message) =>
      message._tag === "chunk" ? [message.chunk] : []
    );
    expect(chunks.map((chunk) => chunk.payload)).toEqual([
      { kind: "text", text: "one " },
      { kind: "text", text: "two " },
      { data: { done: true }, kind: "data" },
    ]);
    expect(chunks.every((chunk) => chunk.path.at(-1) === "counting")).toBe(
      true
    );
    await engine.dispose();
  });
});

function text(path: readonly string[], value: string): ChannelMessage {
  return {
    _tag: "chunk",
    chunk: {
      at: "2026-09-22T14:30:00.000Z",
      path,
      payload: { kind: "text", text: value },
      stepId: path.join("."),
    },
  };
}

describe("streamDelta", () => {
  it("takes text from the selected step and the steps under it", () => {
    expect(streamDelta(text(["write"], "a"), "write")).toBe("a");
    expect(streamDelta(text(["write", "draft"], "b"), "write")).toBe("b");
    expect(streamDelta(text(["writer"], "c"), "write")).toBeUndefined();
    expect(streamDelta(text(["find"], "d"))).toBe("d");
  });

  it("ignores data chunks", () => {
    const data: ChannelMessage = {
      _tag: "chunk",
      chunk: {
        at: "2026-09-22T14:30:00.000Z",
        path: ["write"],
        payload: { data: 1, kind: "data" },
        stepId: "write",
      },
    };
    expect(streamDelta(data)).toBeUndefined();
  });
});

describe("appendStream", () => {
  it("keeps the most recent twenty thousand characters", () => {
    const appended = appendStream("x".repeat(20_000), "yz");
    expect(appended).toHaveLength(20_000);
    expect(appended.endsWith("yz")).toBe(true);
  });
});

describe("streamTail", () => {
  it("shows the last lines, and one blank line before any output", () => {
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index}`);
    expect(streamTail(lines.join("\n"))).toEqual(
      lines.slice(-STREAM_TAIL_LINES)
    );
    expect(streamTail("")).toEqual([""]);
  });
});
