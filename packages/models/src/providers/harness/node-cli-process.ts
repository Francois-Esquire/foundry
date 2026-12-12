import type { ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import type { CliProcess } from "./cli-process";

export function nodeCliProcess(child: ChildProcess): CliProcess {
  if (!(child.stdin && child.stdout)) {
    if (child.listenerCount("error") === 0) {
      child.once("error", () => undefined);
    }
    throw new Error("CLI child process must expose piped stdin and stdout.");
  }
  const exited = new Promise<{
    readonly exitCode: number | null;
    readonly signal: string | null;
  }>((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ exitCode: child.exitCode, signal: child.signalCode });
      return;
    }
    const onExit = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      child.off("error", onError);
      resolve({ exitCode, signal });
    };
    const onError = (error: Error) => {
      child.off("exit", onExit);
      reject(error);
    };
    child.once("exit", onExit);
    child.once("error", onError);
  });

  return {
    exited,
    kill: (signal) => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal as NodeJS.Signals | undefined);
      }
    },
    ...(child.stderr
      ? {
          stderr: Readable.toWeb(
            child.stderr
          ) as unknown as ReadableStream<Uint8Array>,
        }
      : {}),
    stdin: Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>,
    stdout: Readable.toWeb(
      child.stdout
    ) as unknown as ReadableStream<Uint8Array>,
  };
}
