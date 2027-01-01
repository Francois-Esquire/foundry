import { setTimeout } from "node:timers/promises";
import { isGone } from "@foundry/lib/node/process-identity";
import {
  type EndRecord,
  RunOutputError,
  type TerminalStatus,
} from "~/lib/runs/output";
import {
  databaseRunHolder,
  hasRunOutput,
  holdingOf,
  readRunOutput,
  storedRun,
} from "~/storage/output";

const QUEUED_POLL_MS = 250;

async function queuedEnd(
  marblesDir: string,
  runId: string,
  signal: AbortSignal | undefined,
  queued: () => void
): Promise<EndRecord | undefined> {
  let told = false;
  for (;;) {
    const record = await storedRun(marblesDir, runId);
    if (
      record?.status === "queued" &&
      record.owner !== undefined &&
      isGone(record.owner)
    ) {
      throw new RunOutputError(
        `run "${runId}" waits in its queue, but the process that queued it is gone and no other holds it`
      );
    }
    const holding = holdingOf(record);
    if (holding.kind === "settled") {
      return hasRunOutput(marblesDir, runId) ? undefined : holding.end;
    }
    if (record?.status !== "queued") {
      return;
    }
    if (!told) {
      queued();
      told = true;
    }
    await setTimeout(QUEUED_POLL_MS, undefined, { signal });
  }
}

export async function watchRun(
  marblesDir: string,
  runId: string,
  {
    write,
    signal,
  }: { readonly write: (text: string) => void; readonly signal?: AbortSignal }
): Promise<TerminalStatus> {
  let newline = true;
  const line = (text: string): void => {
    if (!newline) {
      write("\n");
    }
    write(`${text}\n`);
    newline = true;
  };
  const ended = await queuedEnd(marblesDir, runId, signal, () =>
    line(`[run] ${runId} waits in its queue`)
  );
  if (ended !== undefined) {
    if (ended.error !== undefined) {
      line(ended.error);
    }
    line(`[run] ${runId} ${ended.status}`);
    return ended.status;
  }
  for await (const record of readRunOutput(
    marblesDir,
    runId,
    signal,
    databaseRunHolder(marblesDir, runId)
  )) {
    if (record.type === "start") {
      line(`[run] ${runId} ${record.name} running`);
    } else if (record.type === "text") {
      write(record.text);
      if (record.text.length > 0) {
        newline = record.text.endsWith("\n");
      }
    } else {
      if (record.output !== undefined) {
        line(record.output);
      }
      if (record.error !== undefined) {
        line(record.error);
      }
      line(`[run] ${runId} ${record.status}`);
      return record.status;
    }
  }
  throw new Error("run output ended without a terminal record");
}
