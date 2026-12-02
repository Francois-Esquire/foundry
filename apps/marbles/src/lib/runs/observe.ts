import type { ChannelEvent } from "@foundry/workflows/channels";
import type { ChunkOrigin } from "~/lib/runs/output";
import type { AttachedWorkflow } from "~/lib/runs/queue";
import { type ThreadPart, threadLine, threadPart } from "~/lib/runs/thread";
import { formatLogValues } from "~/lib/shared/log";

export async function observeSteps(
  name: string,
  workflow: Pick<AttachedWorkflow, "root">,
  {
    print,
    onEvent,
    signal: stop,
    write,
  }: {
    readonly print: (line: string) => void;
    readonly onEvent?: (event: ChannelEvent) => void;
    readonly signal?: AbortSignal;
    readonly write?: (
      text: string,
      chunk?: ChunkOrigin,
      part?: ThreadPart
    ) => void;
  }
): Promise<void> {
  const rootDepth = workflow.root.path.length;
  const reader = workflow.root.subscribe().getReader();
  const signal = stop
    ? AbortSignal.any([workflow.root.signal, stop])
    : workflow.root.signal;
  const cancel = () => {
    reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) {
    cancel();
  }
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      if (value._tag !== "event") {
        const { payload, ...chunk } = value.chunk;
        if (payload.kind === "text") {
          write?.(payload.text, chunk);
          continue;
        }
        const part = threadPart(payload.data);
        write?.(
          `${part ? threadLine(part) : formatLogValues([payload.data])}\n`,
          chunk,
          part
        );
        continue;
      }
      onEvent?.(value.event);
      const line = describe(name, value.event);
      if (line) {
        const text = `[step] ${line}`;
        print(text);
        write?.(`${text}\n`);
      }
      if (isTerminal(value.event) && value.event.path.length === rootDepth) {
        return;
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

function describe(name: string, event: ChannelEvent): string | undefined {
  const path = [name, ...event.path.slice(1)].join(".");
  if (event._tag === "step.started") {
    return `${path} started`;
  }
  if (event._tag === "step.complete") {
    return `${path} complete`;
  }
  if (event._tag === "step.failed") {
    return `${path} failed: ${event.error.message}`;
  }
  if (event._tag === "step.bailed") {
    return `${path} bailed`;
  }
  if (event._tag === "step.aborted") {
    return `${path} aborted`;
  }
  return undefined;
}

function isTerminal(event: ChannelEvent): boolean {
  return (
    event._tag === "step.complete" ||
    event._tag === "step.failed" ||
    event._tag === "step.bailed" ||
    event._tag === "step.aborted"
  );
}
