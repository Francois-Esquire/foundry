import { spawn } from "node:child_process";
import { once } from "node:events";
import type { SandboxPipedProcess } from "@foundry/sandbox";

export function hostProcess(argv: readonly string[]): SandboxPipedProcess {
  const [file = "true", ...args] = argv;
  const child = spawn(file, args, { stdio: "pipe" });
  const exited = once(child, "exit").then(([code]) => ({
    exitCode: typeof code === "number" ? code : 137,
  }));
  return Object.assign(child, { exited }) as unknown as SandboxPipedProcess;
}
