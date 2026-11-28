import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  CliLineChannel,
  type CliLineChannelCloseReason,
} from "../../providers/harness/cli-process";
import { nodeCliProcess } from "../../providers/harness/node-cli-process";

describe("nodeCliProcess", () => {
  it("drains queued stdout lines from a real Node child that exits immediately and unlocks all streams", async () => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        [
          'process.stderr.write("diagnostic\\n");',
          'process.stdout.write(\'{"seq":1}\\n{"seq":2}\\n{"seq":3}\\n\');',
        ].join(" "),
      ],
      { stdio: ["pipe", "pipe", "pipe"] }
    );
    const processHandle = nodeCliProcess(child);
    const lines: string[] = [];
    let closeReason: CliLineChannelCloseReason | undefined;

    const channel = new CliLineChannel(processHandle, {
      label: "Node CLI",
      maxLineBytes: 1024,
      onClose: (_error, reason) => {
        closeReason = reason;
      },
      onLine: (line) => {
        lines.push(line);
      },
      signal: new AbortController().signal,
    });

    await channel.settled;
    expect(await processHandle.exited).toEqual({ exitCode: 0, signal: null });
    expect(lines).toEqual(['{"seq":1}', '{"seq":2}', '{"seq":3}']);
    expect(closeReason).toBe("exited");
    expect(processHandle.stdout.locked).toBe(false);
    expect(processHandle.stdin.locked).toBe(false);
    expect(processHandle.stderr?.locked).toBe(false);
  });
});
