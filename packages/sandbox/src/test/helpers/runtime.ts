import { createMicrosandboxDriver } from "@foundry/sandbox/providers/microsandbox";

export async function ensureMicrosandboxRuntime(): Promise<void> {
  const runtime = createMicrosandboxDriver();
  if (await runtime.isInstalled?.()) {
    return;
  }
  if (!process.env.MSB_HOME) {
    throw new Error(
      "The MicroSandbox runtime is not installed. Set MSB_HOME to an isolated directory and the integration run installs it there."
    );
  }
  await runtime.install?.();
}
