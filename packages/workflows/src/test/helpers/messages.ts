import type { ChannelMessage } from "@foundry/workflows/channels";

export const tick = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

export const collect = async (
  stream: ReadableStream<ChannelMessage>,
  into: ChannelMessage[]
) => {
  for await (const message of stream) {
    into.push(message);
  }
};

export const read = async <T>(stream: ReadableStream<T>, count: number) => {
  const reader = stream.getReader();
  const seen: T[] = [];
  while (seen.length < count) {
    const next = await reader.read();
    if (next.done) {
      break;
    }
    seen.push(next.value);
  }
  reader.releaseLock();
  return seen;
};

export const eventsOf = (messages: readonly ChannelMessage[]) =>
  messages.flatMap((message) =>
    message._tag === "event" ? [message.event] : []
  );

export const chunksOf = (messages: readonly ChannelMessage[]) =>
  messages.flatMap((message) =>
    message._tag === "chunk" ? [message.chunk.payload] : []
  );

export const chunkTrail = (messages: readonly ChannelMessage[]) =>
  messages.flatMap((message) =>
    message._tag === "chunk" && message.chunk.payload.kind === "text"
      ? [`${message.chunk.path.join(".")}:${message.chunk.payload.text}`]
      : []
  );
