import { NonSerializableValueError } from "./types";

export function assertSerializable(value: unknown, where: string): void {
  if (value === undefined) {
    return;
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new NonSerializableValueError(
      `${where}: value is not JSON-serializable (${reason})`,
      { cause: err }
    );
  }
  if (serialized === undefined) {
    throw new NonSerializableValueError(
      `${where}: value is not JSON-serializable (JSON.stringify returned undefined)`
    );
  }
}

export async function pipeSource<T>(
  source: ReadableStream<T> | AsyncIterable<T>,
  signal: AbortSignal,
  write: (value: unknown) => void
): Promise<void> {
  if (signal.aborted) {
    return;
  }

  if (source instanceof ReadableStream) {
    const reader = source.getReader();
    const onAbort = (): void => {
      reader.cancel().catch(() => undefined);
    };
    signal.addEventListener("abort", onAbort);
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          return;
        }
        write(value);
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      releaseReader(reader);
    }
    return;
  }

  const iter: AsyncIterator<T> = source[Symbol.asyncIterator]();
  const onAbort = (): void => {
    iter.return?.().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort);
  try {
    while (!signal.aborted) {
      const result = await iter.next();
      if (result.done) {
        return;
      }
      write(result.value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function releaseReader(reader: { releaseLock(): void }): void {
  try {
    reader.releaseLock();
  } catch {
    // biome-ignore lint/complexity/noUselessReturn: End the best-effort operation on failure.
    return;
  }
}
