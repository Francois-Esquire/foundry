import { spawnSync } from "node:child_process";
import { stat, writeFile } from "node:fs/promises";
import { processAlive } from "@foundry/lib/node/process-identity";

export function exitedPid(): number {
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  if (pid === undefined || processAlive(pid)) {
    throw new Error("could not find an exited pid");
  }
  return pid;
}

export async function lockedBy(
  path: string,
  owner: { readonly pid: number; readonly started: string }
): Promise<void> {
  await writeFile(path, String(owner.pid));
  const { ctimeMs, ino } = await stat(path);
  await writeFile(
    `${path}.owner`,
    JSON.stringify({ ctimeMs, ino, pid: owner.pid, started: owner.started })
  );
}
