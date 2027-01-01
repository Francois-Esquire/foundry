import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
} from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { setTimeout } from "node:timers/promises";
import {
  isGone,
  type ProcessIdentity,
} from "@foundry/lib/node/process-identity";
import type { ChannelMessage } from "@foundry/workflows/channels";
import { asBusy } from "~/database/busy";
import { readExecution } from "~/database/executions";
import { readDatabase } from "~/database/open";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import type { ExecutionRun } from "~/lib/executions/record";
import {
  type EndRecord,
  type OutputRecord,
  outputRecordSchema,
  RunOutput as PortableRunOutput,
  RunOutputError,
  type RunOutputOptions,
  type RunOutputSink,
} from "~/lib/runs/output";
import { databasePath, outputDirPath, outputFilePath } from "~/paths";

export type { OutputRecord, RunOutputOptions } from "~/lib/runs/output";

export type RunHolding =
  | { readonly kind: "held" }
  | { readonly kind: "lost" }
  | { readonly kind: "settled"; readonly end: EndRecord };

export type RunHolder = () => Promise<RunHolding>;

const SETTLED_AS: Partial<Record<ExecutionRun["status"], EndRecord["status"]>> =
  {
    cancelled: "cancelled",
    complete: "completed",
    failed: "failed",
  };

export function holdingOf(record: ExecutionRun | null | undefined): RunHolding {
  if (record === null || record === undefined) {
    return { kind: "lost" };
  }
  const settled = SETTLED_AS[record.status];
  if (settled !== undefined) {
    const error = record.error?.message ?? record.error?.code;
    return {
      end: {
        status: settled,
        type: "end",
        ...(error === undefined ? {} : { error }),
      },
      kind: "settled",
    };
  }
  if (record.status === "queued" || record.status === "suspended") {
    return { kind: "held" };
  }
  if (
    record.status === "running" &&
    record.owner !== undefined &&
    !isGone(record.owner)
  ) {
    return { kind: "held" };
  }
  return { kind: "lost" };
}

export function storedRun(marblesDir: string, runId: string) {
  return asBusy(() =>
    readDatabase(databasePath(marblesDir), (database) =>
      readExecution(database, runId)
    )
  );
}

export function databaseRunHolder(
  marblesDir: string,
  runId: string
): RunHolder {
  return async () => holdingOf(await storedRun(marblesDir, runId));
}

const POLL_MS = 100;
const HANDOVER_POLL_MS = 1000;
const START_RECORD_WAIT_MS = 2000;
const RUN_ID = /^[a-zA-Z0-9_-]+$/;

function outputPath(marblesDir: string, runId: string): string {
  if (!RUN_ID.test(runId)) {
    throw new RunOutputError("invalid run ID");
  }
  return outputFilePath(marblesDir, runId);
}

function removeRunOutput(marblesDir: string, runId: string): void {
  rmSync(outputPath(marblesDir, runId), { force: true });
}

export class FileRunOutputSink implements RunOutputSink {
  readonly #marblesDir: string;
  #ensured: boolean;

  constructor(marblesDir: string) {
    this.#marblesDir = marblesDir;
    this.#ensured = false;
  }

  append(runId: string, record: OutputRecord): void {
    const path = outputPath(this.#marblesDir, runId);
    if (!this.#ensured) {
      mkdirSync(outputDirPath(this.#marblesDir), { recursive: true });
      this.#ensured = true;
    }
    appendFileSync(path, `${JSON.stringify(record)}\n`);
  }

  remove(runId: string): void {
    removeRunOutput(this.#marblesDir, runId);
  }
}

export class RunOutput extends PortableRunOutput {
  constructor(
    marblesDir: string | undefined,
    runId: string,
    name: string,
    warn: (line: string) => void,
    options?: RunOutputOptions
  ) {
    if (options?.sink !== undefined || marblesDir === undefined) {
      super(marblesDir, runId, name, warn, options);
      return;
    }
    outputPath(marblesDir, runId);
    super(marblesDir, runId, name, warn, {
      liveness: options?.liveness ?? NODE_OWNER_LIVENESS,
      sink: new FileRunOutputSink(marblesDir),
    });
  }
}

export function hasRunOutput(marblesDir: string, runId: string): boolean {
  return existsSync(outputPath(marblesDir, runId));
}

function openOutput(marblesDir: string, runId: string): number {
  try {
    return openSync(outputPath(marblesDir, runId), "r");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new RunOutputError(
        `no saved output for run "${runId}" under ${marblesDir}`,
        { cause: error }
      );
    }
    throw error;
  }
}

class OutputReader {
  readonly #runId: string;
  #pending = "";
  #owner: ProcessIdentity | undefined;

  constructor(runId: string) {
    this.#runId = runId;
  }

  *consume(text: string): Generator<OutputRecord> {
    this.#pending += text;
    let end = this.#pending.indexOf("\n");
    while (end !== -1) {
      const record = outputRecordSchema.parse(
        JSON.parse(this.#pending.slice(0, end))
      );
      this.#pending = this.#pending.slice(end + 1);
      if (record.type === "start") {
        if (record.runId !== this.#runId) {
          throw new RunOutputError("run output belongs to a different run");
        }
        this.#owner = { pid: record.pid, started: record.started ?? null };
      }
      yield record;
      end = this.#pending.indexOf("\n");
    }
  }

  get owner(): ProcessIdentity | undefined {
    return this.#owner;
  }
}

interface Following {
  exited: ProcessIdentity | undefined;
  readonly holder: RunHolder | undefined;
  readonly isOwnerGone: (owner: ProcessIdentity) => boolean;
  readonly opened: number;
  readonly reader: OutputReader;
  readonly runId: string;
  stored: EndRecord | undefined;
}

type Idle = { readonly end: EndRecord } | { readonly wait: number };

async function idle(following: Following): Promise<Idle> {
  const { reader, runId, stored } = following;
  if (stored !== undefined) {
    return { end: stored };
  }
  const { owner } = reader;
  if (owner === undefined) {
    if (performance.now() - following.opened >= START_RECORD_WAIT_MS) {
      throw new RunOutputError(
        `run "${runId}" has no readable start record in its output`
      );
    }
    return { wait: POLL_MS };
  }
  if (following.exited === owner) {
    const holding = (await following.holder?.()) ?? {
      kind: "lost",
    };
    if (holding.kind === "settled") {
      following.stored = holding.end;
      return { wait: 0 };
    }
    if (holding.kind === "lost") {
      throw new RunOutputError(
        `run "${runId}" lost its owner before recording completion`
      );
    }
    following.exited = undefined;
    return { wait: HANDOVER_POLL_MS };
  }
  if (following.isOwnerGone(owner)) {
    following.exited = owner;
    return { wait: 0 };
  }
  return { wait: POLL_MS };
}

export async function* readRunOutput(
  marblesDir: string,
  runId: string,
  signal?: AbortSignal,
  holder?: RunHolder,
  isOwnerGone: (owner: ProcessIdentity) => boolean = isGone
): AsyncGenerator<OutputRecord> {
  let fd: number | undefined;
  try {
    fd = openOutput(marblesDir, runId);
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.alloc(65_536);
    let position = 0;
    const reader = new OutputReader(runId);
    const following: Following = {
      exited: undefined,
      holder,
      isOwnerGone,
      opened: performance.now(),
      reader,
      runId,
      stored: undefined,
    };
    for (;;) {
      signal?.throwIfAborted();
      const count = readSync(fd, buffer, 0, buffer.length, position);
      position += count;
      for (const record of reader.consume(
        decoder.write(buffer.subarray(0, count))
      )) {
        yield record;
        if (record.type === "end") {
          return;
        }
      }
      if (count !== 0) {
        continue;
      }
      const next = await idle(following);
      if ("end" in next) {
        yield next.end;
        return;
      }
      if (next.wait > 0) {
        await setTimeout(next.wait, undefined, { signal });
      }
    }
  } catch (error) {
    if (signal?.aborted || error instanceof RunOutputError) {
      throw error;
    }
    throw new RunOutputError(
      `cannot read output for run "${runId}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

async function nextChunk(
  records: AsyncGenerator<OutputRecord>
): Promise<ChannelMessage | undefined> {
  for (;;) {
    const next = await records.next();
    if (next.done) {
      return;
    }
    const record = next.value;
    if (record.type === "text" && record.chunk !== undefined) {
      return {
        _tag: "chunk",
        chunk: {
          ...record.chunk,
          payload:
            record.part === undefined
              ? { kind: "text", text: record.text }
              : { data: record.part, kind: "data" },
        },
      };
    }
  }
}

export function runOutputStream(
  marblesDir: string,
  runId: string,
  signal?: AbortSignal,
  holder: RunHolder = databaseRunHolder(marblesDir, runId)
): ReadableStream<ChannelMessage> {
  const reading = new AbortController();
  const records = readRunOutput(
    marblesDir,
    runId,
    signal ? AbortSignal.any([signal, reading.signal]) : reading.signal,
    holder
  );
  let cancelled = false;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    signal?.removeEventListener("abort", abort);
    reading.abort();
    closing ??= records.return(undefined).then(() => undefined);
    return closing;
  };
  const abort = (): void => {
    close().catch(() => undefined);
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) {
    abort();
  }
  return new ReadableStream<ChannelMessage>({
    cancel() {
      cancelled = true;
      return close();
    },
    async pull(controller) {
      const message = await nextChunk(records).catch(() => undefined);
      if (cancelled) {
        return;
      }
      if (message === undefined) {
        signal?.removeEventListener("abort", abort);
        controller.close();
        return;
      }
      controller.enqueue(message);
    },
  });
}
