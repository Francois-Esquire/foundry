import { ensureMicrosandboxRuntime } from "./helpers/runtime";

export async function setup(): Promise<void> {
  await ensureMicrosandboxRuntime();
}
