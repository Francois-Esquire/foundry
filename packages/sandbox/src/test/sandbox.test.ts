import { storageChecks } from "@foundry/core/testing";
import {
  createContainers,
  normalizeSandboxPath,
  type Sandbox,
  SandboxError,
} from "@foundry/sandbox";
import { createFakeDriver } from "@foundry/sandbox/testing";
import {
  createSandboxToolkit,
  createSandboxToolSchemas,
  type SandboxToolEvent,
  type SandboxToolkit,
} from "@foundry/sandbox/tools";
import {
  createVirtualSandbox,
  type VirtualSandbox,
} from "@foundry/sandbox/virtual";
import { beforeEach, describe, expect, it, vi } from "vitest";

const NO_OPTIONS = {};

const text = (bytes: Uint8Array | undefined): string =>
  new TextDecoder().decode(bytes);

const PORTABLE: [
  string,
  () => Promise<{ dispose: () => Promise<void>; sandbox: Sandbox }>,
][] = [
  [
    "virtual",
    () =>
      Promise.resolve({
        dispose: () => Promise.resolve(),
        sandbox: createVirtualSandbox({ environment: { GREETING: "hi" } }),
      }),
  ],
  [
    "container",
    async () => {
      const containers = createContainers({
        defaults: { env: { GREETING: "hi" } },
        driver: createFakeDriver({
          exec: (argv, options) => {
            const line = argv[0] === "sh" ? argv[2] : undefined;
            if (line === "printf '%s' \"$GREETING\"") {
              return {
                exitCode: 0,
                stderr: "",
                stdout: options.env.GREETING ?? "",
              };
            }
            if (line !== undefined) {
              return { exitCode: 0, stderr: "", stdout: "shell value" };
            }
            return { exitCode: 0, stderr: "", stdout: argv.slice(2).join(" ") };
          },
        }),
        instanceLabel: "portable",
      });
      const container = await containers.start({});
      return { dispose: () => containers.shutdown(), sandbox: container };
    },
  ],
];

describe.each(PORTABLE)("a %s sandbox", (_name, create) => {
  it("runs commands and keeps files the way every sandbox does", async () => {
    const { dispose, sandbox } = await create();
    const base = sandbox.workingDirectory;
    const binary = new Uint8Array([0, 1, 127, 255]);
    expect(
      await sandbox.commands.exec(["printf", "%s", "argv value"]),
      "argv"
    ).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "argv value",
    });
    expect(
      await sandbox.commands.exec("printf '%s' 'shell value'"),
      "shell"
    ).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "shell value",
    });
    expect(
      (await sandbox.commands.exec("printf '%s' \"$GREETING\"")).stdout,
      "environment"
    ).toBe("hi");
    await sandbox.files.writeFile("text.txt", "portable");
    await sandbox.files.copyIn({
      "tree/binary.dat": binary,
      "tree/nested/deep.txt": "deep",
    });
    expect(text(await sandbox.files.readFile("./text.txt")), "text").toBe(
      "portable"
    );
    expect(
      await sandbox.files.readFile(`${base}/tree/binary.dat`),
      "bytes"
    ).toEqual(binary);
    expect(await sandbox.files.copyOut("tree"), "copied out").toEqual({
      [`${base}/tree/binary.dat`]: binary,
      [`${base}/tree/nested/deep.txt`]: new TextEncoder().encode("deep"),
    });
    expect(new Set(await sandbox.files.list("tree")), "one level").toEqual(
      new Set([
        { path: `${base}/tree/binary.dat`, type: "file" },
        { path: `${base}/tree/nested`, type: "directory" },
      ])
    );
    expect(
      (await sandbox.files.list("tree", { recursive: true })).length,
      "the whole tree"
    ).toBe(3);
    expect(
      await sandbox.files.list("text.txt"),
      "a file lists nothing"
    ).toEqual([]);
    expect(
      await sandbox.files.list("absent"),
      "an absent path lists nothing"
    ).toEqual([]);
    expect(
      [
        await sandbox.files.isDirectory("tree"),
        await sandbox.files.isDirectory("text.txt"),
        await sandbox.files.isDirectory("absent"),
      ],
      "isDirectory"
    ).toEqual([true, false, false]);
    expect(normalizeSandboxPath("./tree//value", base), "normalized").toBe(
      `${base}/tree/value`
    );
    await expect(
      sandbox.files.writeFile("../../host.txt", "x"),
      "traversal"
    ).rejects.toMatchObject({
      code: "invalid_contract",
    });
    await expect(
      Promise.resolve().then(() => sandbox.files.readFile("")),
      "an empty path"
    ).rejects.toMatchObject({
      code: "invalid_contract",
    });
    await dispose();
  });
});

describe("the toolkit on a virtual sandbox", () => {
  let sandbox: VirtualSandbox;
  let events: SandboxToolEvent[];
  let asked: [string, boolean][];
  let now: number;
  let toolkit: SandboxToolkit;
  const run = (
    name: keyof SandboxToolkit["tools"],
    input: Record<string, unknown>
  ) => toolkit.tools[name].execute(input, NO_OPTIONS);
  const grep = (input: Record<string, unknown>) =>
    run("grep", {
      case_insensitive: false,
      line_numbers: false,
      output_mode: "content",
      ...input,
    });

  beforeEach(() => {
    sandbox = createVirtualSandbox({
      files: {
        "README.md": "readme TODO\n",
        "src/a.ts": "let x = 1;\nlet x = 2;\n// TODO fix\n",
        "src/nested/b.ts": "export const b = 1;\n",
        "src/nested/c.txt": "c",
      },
    });

    events = [];
    now = 1000;
    asked = [];
    toolkit = createSandboxToolkit(sandbox, {
      audit: { record: (event) => events.push(event) },
      limits: { maxCallsPerMinute: 100, maxOutputChars: 200 },
      now: () => now,
      resolvePath: (path, { create }) => {
        asked.push([path, create]);
        return Promise.resolve(
          path.replace("/workspace/link", "/workspace/src")
        );
      },
    });
  });

  it("describes its tools, then reads, writes, edits, greps and globs under a path policy", async () => {
    const { instructions, tools } = toolkit;
    expect(Object.keys(tools), "tool order").toEqual([
      "read",
      "write",
      "edit",
      "grep",
      "glob",
      "cd",
      "bash",
    ]);
    expect(instructions, "instructions").toBe(
      createSandboxToolSchemas().instructions
    );
    const schemas = createSandboxToolSchemas({ workingDirectory: "/srv" });
    expect(schemas.instructions, "schemas name the directory").toContain(
      "`/srv`"
    );
    expect(await run("read", { file_path: "src/a.ts" }), "read").toBe(
      "     1\tlet x = 1;\n     2\tlet x = 2;\n     3\t// TODO fix\n     4\t"
    );
    expect(
      await run("read", { file_path: "src/a.ts", limit: 1, offset: 2 }),
      "paged"
    ).toBe("     2\tlet x = 2;");
    expect(
      await run("read", { file_path: "src/a.ts", offset: 99 }),
      "out of range"
    ).toBe("(no lines in range)");
    expect(
      await run("write", { content: "", file_path: "empty.txt" }),
      "write nothing"
    ).toBe("Wrote 0 bytes to /workspace/empty.txt");
    expect(await run("read", { file_path: "empty.txt" }), "read nothing").toBe(
      "(empty file)"
    );
    expect(
      await run("write", { content: "y", file_path: "link/one.txt" }),
      "write through the policy"
    ).toBe("Wrote 1 byte to /workspace/link/one.txt");
    expect(
      text(await sandbox.files.readFile("src/one.txt")),
      "written where the policy said"
    ).toBe("y");
    await expect(
      run("edit", {
        file_path: "src/a.ts",
        new_string: "const x",
        old_string: "let x",
      }),
      "ambiguous"
    ).rejects.toThrow("not unique");
    await expect(
      run("edit", { file_path: "src/a.ts", new_string: "x", old_string: "x" }),
      "identical"
    ).rejects.toThrow("identical");
    await expect(
      run("edit", {
        file_path: "src/a.ts",
        new_string: "x",
        old_string: "absent",
      }),
      "absent"
    ).rejects.toThrow("not found");
    expect(
      await run("edit", {
        file_path: "src/a.ts",
        new_string: "const x",
        old_string: "let x",
        replace_all: true,
      }),
      "replace all"
    ).toBe("Edited /workspace/src/a.ts (2 replacements).");
    expect(
      await run("edit", {
        file_path: "src/a.ts",
        new_string: "// DONE",
        old_string: "// TODO fix",
      }),
      "one edit"
    ).toBe("Edited /workspace/src/a.ts (1 replacement).");
    expect(await grep({ pattern: "TODO" }), "grep content").toBe(
      "/workspace/README.md:readme TODO"
    );
    expect(
      await grep({
        case_insensitive: true,
        output_mode: "files_with_matches",
        pattern: "todo",
      }),
      "grep files"
    ).toBe("/workspace/README.md");
    expect(
      await grep({ output_mode: "count", path: "src/nested", pattern: "b" }),
      "grep count"
    ).toBe("/workspace/src/nested/b.ts:1\n/workspace/src/nested/c.txt:0");
    expect(
      await grep({ glob: "*.ts", line_numbers: true, pattern: "const" }),
      "grep by glob"
    ).toBe(
      "/workspace/src/a.ts:1:const x = 1;\n/workspace/src/a.ts:2:const x = 2;\n/workspace/src/nested/b.ts:1:export const b = 1;"
    );
    expect(
      await grep({ glob: "*.rs", pattern: "const" }),
      "grep by glob, nothing"
    ).toBe("No matches found.");
    expect(await grep({ pattern: "absent" }), "no match").toBe(
      "No matches found."
    );
    await expect(grep({ pattern: "[" }), "grep failure").rejects.toThrow(
      "grep failed"
    );
    await expect(
      grep({ glob: "*.ts", path: "nowhere", pattern: "x" }),
      "find failure"
    ).rejects.toThrow("grep failed");
    expect(await run("glob", { pattern: "**/*.ts" }), "glob").toBe(
      "src/a.ts\nsrc/nested/b.ts"
    );
    expect(
      await run("glob", { path: "src", pattern: "*.ts" }),
      "glob in a directory"
    ).toBe("src/a.ts");
    expect(await run("glob", { pattern: "**/*.rs" }), "glob nothing").toBe(
      "No files found."
    );
    expect(
      await run("glob", { path: "/", pattern: "workspace/README.md" }),
      "glob from the root"
    ).toBe("README.md");
    expect(
      await run("glob", { path: "link", pattern: "*.ts" }),
      "glob computes prefix from resolvedBase after resolvePath rewrite"
    ).toBe("src/a.ts");
    expect(
      await grep({ glob: "*.ts", pattern: "definitely_absent_token" }),
      "grep with fileGlob and no matches returns No matches found."
    ).toBe("No matches found.");
    expect(asked.slice(0, 2), "the path policy sees resolved paths").toEqual([
      ["/workspace/src/a.ts", false],
      ["/workspace/src/a.ts", false],
    ]);
    expect(asked, "writes ask to create").toContainEqual([
      "/workspace/link/one.txt",
      true,
    ]);
    expect(
      events
        .filter((event) => event.tool === "edit")
        .map((event) => event.outcome),
      "edit outcomes"
    ).toEqual(["failed", "failed", "failed", "allowed", "allowed"]);
    expect(
      await sandbox.files.copyOut("README.md"),
      "one virtual file out"
    ).toEqual({
      "/workspace/README.md": new TextEncoder().encode("readme TODO\n"),
    });
    await sandbox.commands.exec("ln -s README.md link.md");
    expect(await sandbox.files.readLink("link.md"), "a virtual link").toBe(
      "README.md"
    );
  });

  it("moves the working directory with cd and runs bash from there", async () => {
    const { tools } = toolkit;
    await expect(
      run("cd", { path: "nowhere" }),
      "cd nowhere"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    expect(await run("cd", { path: "src/nested" }), "cd").toBe(
      "Working directory is now /workspace/src/nested (2 entries)."
    );
    expect(toolkit.workingDirectory, "moved").toBe("/workspace/src/nested");
    expect(
      await run("read", { file_path: "c.txt" }),
      "relative to the new directory"
    ).toBe("     1\tc");
    await expect(
      run("read", { file_path: "../a.ts" }),
      "only cd walks up"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    await sandbox.files.writeFile("/workspace/void/.keep", "");
    await sandbox.commands.exec("rm /workspace/void/.keep");
    expect(
      await run("cd", { path: "../../void" }),
      "cd up into an empty directory"
    ).toBe("Working directory is now /workspace/void (it is empty).");
    expect(
      await run("cd", { path: "/workspace/./src/.." }),
      "cd absolute"
    ).toContain("/workspace (");
    expect(await run("bash", { command: "pwd" }), "bash").toBe("/workspace");
    expect(await run("bash", { command: "true" }), "bash quiet").toBe(
      "(no output)"
    );
    expect(
      await run("bash", { command: "echo out; echo err >&2; exit 3" }),
      "bash result"
    ).toBe("out\n[stderr]\nerr\n[exit code 3]");
    expect(
      String(await run("bash", { command: "printf '%0300d' 0" })).length,
      "clipped"
    ).toBe(200);
    expect(
      await run("bash", { command: "echo fast", timeout: 1000 }),
      "bash timeout unused"
    ).toBe("fast");
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      tools.bash.execute(
        { command: "sleep 1" },
        { abortSignal: aborted.signal }
      ),
      "bash cancelled"
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(
      events.find(
        (event) => event.tool === "cd" && event.outcome === "allowed"
      ),
      "cd records where it landed"
    ).toMatchObject({
      path: "/workspace/src/nested",
    });
    expect(
      events.find((event) => event.truncated === true),
      "clipped output recorded"
    ).toMatchObject({ tool: "bash" });
    expect(
      events.find(
        (event) => event.tool === "read" && event.outcome === "refused"
      ),
      "a refusal"
    ).toMatchObject({
      reason: "invalid_contract",
    });
  });

  it("keeps a host policy's refusal reasons, and limits calls per minute", async () => {
    const { instructions } = toolkit;
    const policed = createSandboxToolkit(sandbox, {
      audit: { record: (event) => events.push(event) },
      resolvePath: (path) => {
        if (path.endsWith("secret")) {
          return Promise.reject(
            Object.assign(new Error("denied"), { reason: "policy" })
          );
        }
        if (path.endsWith("private")) {
          return Promise.reject(
            new SandboxError("provider_failed", "hidden", {
              details: { reason: "hidden" },
            })
          );
        }
        return Promise.resolve(path);
      },
    });
    await expect(
      policed.tools.read.execute({ file_path: "secret" }, NO_OPTIONS),
      "a host policy refusal"
    ).rejects.toThrow("denied");
    await expect(
      policed.tools.read.execute({ file_path: "private" }, NO_OPTIONS),
      "a refusal with details"
    ).rejects.toThrow("hidden");
    expect(
      events.slice(-2).map((event) => [event.outcome, event.reason]),
      "refusals keep their reasons"
    ).toEqual([
      ["refused", "policy"],
      ["refused", "hidden"],
    ]);
    expect(
      await policed.tools.bash.execute(
        { command: "echo both", timeout: 1000 },
        { abortSignal: new AbortController().signal }
      ),
      "a timeout and a caller's signal together"
    ).toBe("both");

    const limited = createSandboxToolkit(sandbox, {
      audit: {
        record: () => {
          throw new Error("audit sink down");
        },
      },
      limits: { maxCallsPerMinute: 1 },
      now: () => now,
      tools: ["read"],
    });
    expect(limited.instructions, "a fixed working directory").toContain(
      "the working directory `/workspace` unless"
    );
    expect(instructions, "cd moves it").toContain(
      "starts at `/workspace` and `cd` moves"
    );
    await limited.tools.read.execute({ file_path: "README.md" }, NO_OPTIONS);
    await expect(
      limited.tools.read.execute({ file_path: "README.md" }, NO_OPTIONS),
      "rate"
    ).rejects.toThrow("Rate limit reached");
    now += 61_000;
    expect(
      await limited.tools.read.execute({ file_path: "README.md" }, NO_OPTIONS),
      "the window rolls"
    ).toContain("readme");
  });
});

describe("a virtual sandbox's storage", () => {
  for (const check of storageChecks) {
    it(check.name, async () => {
      const sandbox = createVirtualSandbox({
        files: { "kept.txt": "original", "nested/value.txt": "nested" },
      });
      await sandbox.bash.fs.mkdir("/workspace/empty");
      await sandbox.bash.fs.symlink("kept.txt", "/workspace/link");
      await check.run({
        failNextDirectoryRead() {
          vi.spyOn(sandbox.bash.fs, "lstat").mockRejectedValueOnce(
            new Error("entry inspection failed")
          );
        },
        failNextReplacement() {
          vi.spyOn(sandbox.bash.fs, "mv").mockRejectedValueOnce(
            new Error("rename failed")
          );
        },
        root: sandbox.workingDirectory,
        storage: sandbox.files,
      });
    });
  }

  it("shares one filesystem with its commands, and tells a watcher about every change", async () => {
    const sandbox = createVirtualSandbox({
      files: { "a.txt": "initial" },
      workingDirectory: "/work/./",
    });
    expect(sandbox.workingDirectory, "normalized working directory").toBe(
      "/work"
    );
    let changes = 0;
    const subscription = await sandbox.files.watch(
      "/work",
      () => {
        changes += 1;
      },
      () => undefined
    );
    await sandbox.bash.fs.chmod("/work/a.txt", 0o755);
    await sandbox.files.replaceFile(
      "a.txt",
      new TextEncoder().encode("updated")
    );
    expect(
      await sandbox.commands.exec("cat a.txt"),
      "commands see replaced bytes"
    ).toMatchObject({ stdout: "updated" });
    expect(
      (await sandbox.bash.fs.stat("/work/a.txt")).mode,
      "permissions kept"
    ).toBe(0o755);
    for (const command of [
      "echo changed > a.txt",
      "echo appended >> a.txt",
      "mkdir empty",
      "cp a.txt b.txt",
      "mv b.txt c.txt",
      "ln -s a.txt link.txt",
      "rm c.txt",
      "touch a.txt",
      "ln a.txt hard.txt",
    ]) {
      const before = changes;
      expect((await sandbox.commands.exec(command)).exitCode, command).toBe(0);
      expect(changes, `${command} observed`).toBeGreaterThan(before);
    }
    expect(await sandbox.files.list("."), "links listed").toContainEqual({
      path: "/work/link.txt",
      type: "symlink",
    });
    expect(
      await sandbox.files.copyOut("link.txt"),
      "a link copies out as nothing"
    ).toEqual({});
    expect(await sandbox.files.lstat("link.txt"), "lstat a link").toEqual({
      type: "symlink",
    });
    await expect(
      sandbox.files.replaceFile("link.txt", new Uint8Array()),
      "replace a link"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    await expect(
      sandbox.files.readFile("empty"),
      "read a directory"
    ).rejects.toMatchObject({ code: "provider_failed" });
    await subscription.close();
    const before = changes;
    await sandbox.commands.exec("echo stopped > a.txt");
    expect(changes, "unsubscribed").toBe(before);
    expect(
      await createVirtualSandbox().files.list("/workspace"),
      "another sandbox sees none of it"
    ).toEqual([]);
    expect(
      (await sandbox.commands.exec(["echo first; echo second"])).exitCode,
      "argv[0] is one name"
    ).toBe(127);
    expect(
      (await sandbox.commands.exec(["printf", "%s", "$HOME"])).stdout,
      "argv unexpanded"
    ).toBe("$HOME");
    expect(
      (await sandbox.commands.exec(["it's"])).stderr,
      "quoted name"
    ).toContain("it's");
    await expect(
      sandbox.commands.exec(["", "x"]),
      "an empty command"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    await expect(
      sandbox.commands.exec("  "),
      "a blank line"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      sandbox.commands.exec("echo hi", { signal: cancelled.signal }),
      "cancelled"
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(
      (
        await sandbox.commands.exec("pwd", {
          cwd: "empty",
          environment: { A: "1" },
        })
      ).stdout.trim(),
      "cwd"
    ).toBe("/work/empty");
    expect(
      () => createVirtualSandbox({ workingDirectory: "work" }),
      "a relative working directory"
    ).toThrow("must be absolute");
  });
});
