import { constants } from "node:os";
import { Writable } from "node:stream";
import type { ExecHandle, ExecSink } from "microsandbox";
import { SandboxError } from "../../errors";
import { ProcessController, processError } from "../../node/process-controller";
import type { SandboxPipedProcess } from "../../sandbox";

export async function pipedProcess(
  handle: ExecHandle,
  signal?: AbortSignal
): Promise<SandboxPipedProcess> {
  let sink: ExecSink | null;
  try {
    sink = await handle.takeStdin();
    signal?.throwIfAborted();
    if (!sink) {
      throw new SandboxError(
        "provider_failed",
        "Piped process did not provide stdin"
      );
    }
  } catch (error) {
    await handle[Symbol.asyncDispose]();
    throw error;
  }
  const process = new ProcessController(async (value) => {
    const number =
      typeof value === "number"
        ? value
        : constants.signals[value as NodeJS.Signals];
    if (number === undefined) {
      throw new SandboxError(
        "invalid_contract",
        `Unknown process signal: ${value}`
      );
    }
    await handle.signal(number);
  });
  const input = inputStream(sink);
  input.on("error", (error: Error) => process.fail(error));
  process.stdin.pipe(input);
  process.stdin.once("close", () => input.end());
  const abort = () => {
    process.kill("SIGKILL");
    process.fail(processError(signal?.reason ?? "Process aborted"));
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) {
    abort();
  }
  const drain = async () => {
    try {
      const exitCode = await forwardOutput(handle, process, signal);
      signal?.throwIfAborted();
      process.complete(exitCode);
    } catch (error) {
      process.fail(processError(error));
    } finally {
      signal?.removeEventListener("abort", abort);
      input.destroy();
      await handle[Symbol.asyncDispose]();
    }
  };
  drain().catch((error: unknown) => process.fail(processError(error)));
  return process;
}

function waitForWritable(
  output: Writable,
  signal?: AbortSignal
): Promise<void> {
  if (output.destroyed || output.closed) {
    return Promise.resolve();
  }
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      output.off("drain", onReady);
      output.off("close", onReady);
      output.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onReady = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onAbort = (): void => {
      cleanup();
      reject(processError(signal?.reason ?? "Process aborted"));
    };
    output.once("drain", onReady);
    output.once("close", onReady);
    output.once("error", onError);
    if (signal?.aborted === true) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function forwardOutput(
  handle: ExecHandle,
  process: ProcessController,
  signal?: AbortSignal
): Promise<number> {
  let exitCode: number | undefined;
  for await (const event of handle) {
    if (event === undefined) {
      continue;
    }
    if (event.kind === "stdout" || event.kind === "stderr") {
      const output = event.kind === "stdout" ? process.stdout : process.stderr;
      if (!(output.destroyed || output.write(event.data))) {
        await waitForWritable(output, signal);
      }
    } else if (event.kind === "exited") {
      exitCode = event.code;
    }
  }
  return exitCode ?? (await handle.wait()).code;
}

function inputStream(sink: ExecSink): Writable {
  return new Writable({
    final(done) {
      sink.close().then(
        () => done(),
        (error: unknown) => done(processError(error))
      );
    },
    write(chunk: Buffer, _encoding, done) {
      sink.write(chunk).then(
        () => done(),
        (error: unknown) => done(processError(error))
      );
    },
  });
}
