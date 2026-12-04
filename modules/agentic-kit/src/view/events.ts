import type { RelayEvent } from "../program/relay";

const FRAME_BOUNDARY = /\r?\n\r?\n/;
const LINE_SPLIT = /\r?\n/;

function parseFrame<T>(rawFrame: string): RelayEvent<T> | null {
  const dataLines: string[] = [];
  for (const line of rawFrame.split(LINE_SPLIT)) {
    if (line.startsWith(":") || line.length === 0) {
      continue;
    }
    if (line.startsWith("data:")) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  if (dataLines.length === 0) {
    return null;
  }
  const payload = dataLines.join("\n");
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return {
      code: "malformed-event",
      kind: "gateway-error",
      message: "Malformed SSE JSON payload",
    };
  }
  if (typeof parsed !== "object" || parsed === null || !("kind" in parsed)) {
    return {
      code: "malformed-event",
      kind: "gateway-error",
      message: "Malformed relay event frame",
    };
  }
  const candidate = parsed as Record<string, unknown>;
  if (candidate.kind === "gateway-complete") {
    return { kind: "gateway-complete" };
  }
  if (
    candidate.kind === "gateway-error" &&
    typeof candidate.code === "string"
  ) {
    return {
      code: candidate.code,
      kind: "gateway-error",
      message:
        typeof candidate.message === "string"
          ? candidate.message
          : candidate.code,
    };
  }
  if (candidate.kind === "gateway-event" && "event" in candidate) {
    return { event: candidate.event as T, kind: "gateway-event" };
  }
  return {
    code: "malformed-event",
    kind: "gateway-error",
    message: "Unrecognized relay event frame",
  };
}

export async function* serverSentEvents<T>(
  response: Response,
  signal?: AbortSignal
): AsyncGenerator<RelayEvent<T>> {
  const reader = response.body?.getReader();
  if (!reader) {
    return;
  }
  const stop = () => {
    reader.cancel().catch(() => undefined);
  };
  if (signal?.aborted) {
    stop();
    reader.releaseLock();
    return;
  }
  signal?.addEventListener("abort", stop, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (!signal?.aborted) {
      const read = await reader.read();
      if (read.done) {
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(read.value, { stream: true });
      let match = FRAME_BOUNDARY.exec(buffer);
      while (match !== null) {
        const frame = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const event = parseFrame<T>(frame);
        if (event) {
          yield event;
          if (event.kind === "gateway-error") {
            return;
          }
        }
        match = FRAME_BOUNDARY.exec(buffer);
      }
    }

    if (!signal?.aborted && buffer.trim().length > 0) {
      const trailing = parseFrame<T>(buffer);
      if (trailing) {
        yield trailing;
      }
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
