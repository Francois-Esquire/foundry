import {
  ProcessController,
  prepareSandboxProcess,
} from "@foundry/sandbox/node";
import {
  createSandboxToolkit,
  MAX_EDIT_RESULT_CHARS,
  SandboxRateLimitError,
  type SandboxToolEvent,
} from "@foundry/sandbox/tools";
import { createVirtualSandbox } from "@foundry/sandbox/virtual";
import { describe, expect, it, vi } from "vitest";

const EDIT_LIMIT = /past the \d+-character limit/;

describe("piped processes on Node", () => {
  it("queues stdin across an asynchronous launch and keeps deferred output", async () => {
    const gate = Promise.withResolvers<void>();
    const child = prepareSandboxProcess(async () => {
      await gate.promise;
      const process = new ProcessController(async () => {
        process.stdin.end();
      });
      process.stdin.pipe(process.stdout, { end: false });
      process.stdin.once("end", () => process.complete(0));
      return process;
    });
    const data = Buffer.alloc(1024 * 1024, 255);
    expect(child.stdin.write(data), "back-pressure before launch").toBe(false);
    child.stdin.end();
    const output = Array.fromAsync(child.stdout);
    child.stderr.resume();
    gate.resolve();
    expect(Buffer.concat(await output).equals(data), "every byte").toBe(true);
    expect(await child.exited, "exit").toEqual({ exitCode: 0 });
  });

  it("reports a launch failure through error and completion, and keeps a kill asked for before launch", async () => {
    const failed = prepareSandboxProcess(() =>
      Promise.reject(new Error("launch fixture failed"))
    );
    const error = new Promise<Error>((resolveError) =>
      failed.once("error", resolveError)
    );
    await expect(failed.exited, "completion").rejects.toThrow(
      "launch fixture failed"
    );
    expect(
      [(await error).message, failed.stdin.destroyed, failed.kill()],
      "error"
    ).toEqual(["launch fixture failed", true, false]);

    const odd = prepareSandboxProcess(() =>
      Promise.resolve({ kill: () => true } as never)
    );
    await expect(odd.exited, "not Node streams").rejects.toThrow(
      "requires Node byte streams"
    );

    const gate = Promise.withResolvers<void>();
    const signals: (string | number)[] = [];
    const child = prepareSandboxProcess(async () => {
      await gate.promise;
      const process = new ProcessController(async (signal) => {
        signals.push(signal);
        process.complete(137);
      });
      return process;
    });
    child.stdout.resume();
    child.stderr.resume();
    const listener = () => {
      throw new Error("removed listener ran");
    };
    child.on("exit", listener).off("exit", listener);
    expect([child.kill("SIGKILL"), child.killed], "asked early").toEqual([
      true,
      true,
    ]);
    gate.resolve();
    expect(await child.exited, "killed once launched").toEqual({
      exitCode: 137,
    });
    expect(signals, "the signal asked for").toEqual(["SIGKILL"]);
  });

  it("reaps after signal delivery fails, keeping the delivery error, and fails when output closes early", async () => {
    const signals: (string | number)[] = [];
    const child = new ProcessController((signal) => {
      signals.push(signal);
      return signal === "SIGKILL"
        ? Promise.resolve()
        : Promise.reject(new Error("signal delivery failed"));
    });
    const errors: string[] = [];
    child.on("error", (error) => errors.push(error.message));
    expect(child.kill("SIGTERM"), "asked").toBe(true);
    await expect(child.exited, "the delivery error").rejects.toThrow(
      "signal delivery failed"
    );
    expect([signals, child.stdin.destroyed], "reaped").toEqual([
      ["SIGTERM", "SIGKILL"],
      true,
    ]);
    expect(errors, "reported once").toEqual(["signal delivery failed"]);

    const reapFails = new ProcessController(() =>
      Promise.reject(new Error("reap failed"))
    );
    const reported: string[] = [];
    reapFails.on("error", (error) => reported.push(error.message));
    reapFails.stdout.destroy();
    await expect(reapFails.exited, "closed early").rejects.toThrow(
      "Process output closed before completion"
    );
    await vi.waitFor(() =>
      expect(reported, "the reap failure reported too").toContain("reap failed")
    );
  });
});

describe("the toolkit", () => {
  it("refuses an edit that would grow a file past its limit, leaving it alone", async () => {
    const original = "x".repeat(1024);
    const sandbox = createVirtualSandbox({ files: { "a.txt": original } });
    const { tools } = createSandboxToolkit(sandbox);
    const longer = "y".repeat(Math.ceil(MAX_EDIT_RESULT_CHARS / 1024) + 1);
    await expect(
      tools.edit.execute(
        {
          file_path: "a.txt",
          new_string: longer,
          old_string: "x",
          replace_all: true,
        },
        {}
      ),
      "too big"
    ).rejects.toThrow(EDIT_LIMIT);
    expect(
      new TextDecoder().decode(await sandbox.files.readFile("a.txt")),
      "unchanged"
    ).toBe(original);
    expect(
      await tools.edit.execute(
        {
          file_path: "a.txt",
          new_string: "yy",
          old_string: "x",
          replace_all: true,
        },
        {}
      ),
      "within the limit"
    ).toBe("Edited /workspace/a.txt (1024 replacements).");
  });

  it("audits every tool, the rate refusal itself included, and never fails a call because the audit threw", async () => {
    const events: SandboxToolEvent[] = [];
    const sandbox = createVirtualSandbox({ files: { "a.txt": "a" } });
    const asked: string[] = [];
    const { tools } = createSandboxToolkit(sandbox, {
      audit: { record: (event) => events.push(event) },
      limits: { maxCallsPerMinute: 7 },
      resolvePath: (path) => {
        asked.push(path);
        return Promise.resolve(path);
      },
    });
    const inputs = {
      bash: { command: "true" },
      cd: { path: "." },
      edit: { file_path: "a.txt", new_string: "b", old_string: "a" },
      glob: { pattern: "**/*" },
      grep: {
        case_insensitive: false,
        line_numbers: false,
        output_mode: "content",
        pattern: "a",
      },
      read: { file_path: "a.txt" },
      write: { content: "x", file_path: "w.txt" },
    } as const;
    for (const name of Object.keys(tools) as (keyof typeof tools)[]) {
      await tools[name].execute(inputs[name], {}).catch(() => undefined);
    }
    await expect(
      tools.read.execute(inputs.read, {}),
      "past the rate"
    ).rejects.toThrow(SandboxRateLimitError);
    expect(
      events.map((event) => event.tool),
      "every tool"
    ).toEqual(["read", "write", "edit", "grep", "glob", "cd", "bash", "read"]);
    expect(events.at(-1), "the refusal").toMatchObject({
      outcome: "refused",
      reason: "rate",
    });
    await sandbox.files.writeFile("src/a.ts", "");
    const cdAsked: string[] = [];
    await createSandboxToolkit(sandbox, {
      resolvePath: (path) => {
        cdAsked.push(path);
        return Promise.resolve(path);
      },
    }).tools.cd.execute({ path: "src" }, {});
    expect(cdAsked, "cd asks the host once").toEqual(["/workspace/src"]);
    expect(asked, "every tool asks the host").toContain("/workspace/a.txt");

    const silent = createSandboxToolkit(sandbox, {
      audit: {
        record: () => {
          throw new Error("audit sink down");
        },
      },
    });
    expect(
      await silent.tools.write.execute(
        { content: "kept", file_path: "a.txt" },
        {}
      ),
      "still runs"
    ).toContain("Wrote 4 bytes");
    await expect(
      silent.tools.read.execute({ file_path: "missing.txt" }, {}),
      "its own error"
    ).rejects.not.toThrow("audit sink down");
  });
});
