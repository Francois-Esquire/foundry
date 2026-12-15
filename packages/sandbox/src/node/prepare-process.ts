import { type PassThrough, Readable, Writable } from "node:stream";
import { SandboxError } from "../errors";
import type { SandboxPipedProcess } from "../sandbox";
import { ProcessController, processError } from "./process-controller";

export interface NodeSandboxPipedProcess extends SandboxPipedProcess {
  off(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): this;
  off(event: "error", listener: (error: Error) => void): this;
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): this;
  on(event: "error", listener: (error: Error) => void): this;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): this;
  once(event: "error", listener: (error: Error) => void): this;
  removeListener(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): this;
  removeListener(event: "error", listener: (error: Error) => void): this;
  readonly stderr: Readable;
  readonly stdin: Writable;
  readonly stdout: Readable;
}

export function prepareSandboxProcess(
  launch: () => Promise<SandboxPipedProcess>
): NodeSandboxPipedProcess {
  const started = Promise.resolve().then(launch);
  const process = new ProcessController(async (signal) => {
    const child = await started;
    child.kill(signal);
  });
  const attach = async () => {
    try {
      const child = await started;
      if (
        !(
          child.stdin instanceof Writable &&
          child.stdout instanceof Readable &&
          child.stderr instanceof Readable
        )
      ) {
        child.kill("SIGKILL");
        throw new SandboxError(
          "invalid_contract",
          "Sandbox spawn hook requires Node byte streams"
        );
      }
      const attachOutput = (source: Readable, target: PassThrough): void => {
        const failPrematureClose = (): void => {
          if (
            !(source.readableEnded || target.destroyed || target.writableEnded)
          ) {
            process.failOutput(
              target,
              new SandboxError(
                "provider_failed",
                "Process output closed before completion"
              )
            );
          }
        };
        source.on("error", (error: Error) =>
          process.failOutput(target, processError(error))
        );
        source.once("close", failPrematureClose);
        if (source.readableEnded) {
          target.end();
          return;
        }
        if (source.destroyed) {
          failPrematureClose();
          return;
        }
        source.pipe(target);
      };
      child.stdin.on("error", (error: Error) => process.fail(error));
      process.stdin.pipe(child.stdin);
      attachOutput(child.stdout, process.stdout);
      attachOutput(child.stderr, process.stderr);
      const exit = await child.exited;
      process.complete(exit.exitCode, { endOutputs: false });
    } catch (error) {
      process.fail(processError(error));
    }
  };
  attach().catch((error: unknown) => process.fail(processError(error)));
  return process;
}
