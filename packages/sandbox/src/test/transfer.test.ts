import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createContainers,
  type Sandbox,
  type SandboxPipedProcess,
} from "@foundry/sandbox";
import {
  createArchiveMaterializer,
  transferDirectoryIn,
  transferDirectoryOut,
} from "@foundry/sandbox/node";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { createVirtualSandbox } from "@foundry/sandbox/virtual";
import { describe, expect, it, onTestFinished } from "vitest";

const decode = (bytes: Uint8Array | undefined): string =>
  new TextDecoder().decode(bytes);

const tick = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

interface InstrumentedSandbox {
  readonly dispose: () => Promise<void>;
  readonly getMaxReadConcurrency: () => number;
  readonly getMaxWriteConcurrency: () => number;
  readonly listedDirectories: string[];
  readonly onWrite?: (cb: ((path: string) => void) | undefined) => void;
  readonly resetMetrics: () => void;
  readonly sandbox: Sandbox;
  readonly setIoDelayMs: (ms: number) => void;
}

const HARDENED_SANDBOXES: readonly (readonly [
  string,
  () => Promise<InstrumentedSandbox>,
])[] = [
  [
    "container",
    async () => {
      const runtime = createFakeDriver();
      const containers = createContainers({
        driver: runtime,
        instanceLabel: "transfer",
      });
      const container = await containers.start({});
      const [handle] = runtime.handles;
      if (handle === undefined) {
        throw new Error("expected fake driver handle");
      }

      let ioDelayMs = 0;
      let activeReads = 0;
      let maxReads = 0;
      let activeWrites = 0;
      let maxWrites = 0;
      let writeHook: ((path: string) => void) | undefined;
      const listedDirectories: string[] = [];

      const origList = handle.list.bind(handle);
      const origRead = handle.readFile.bind(handle);
      const origWrite = handle.writeFile.bind(handle);

      handle.list = (path) => {
        listedDirectories.push(path);
        return origList(path);
      };
      handle.readFile = async (path) => {
        activeReads += 1;
        maxReads = Math.max(maxReads, activeReads);
        try {
          if (ioDelayMs > 0) {
            await tick(ioDelayMs);
          }
          return await origRead(path);
        } finally {
          activeReads -= 1;
        }
      };
      handle.writeFile = async (path, content) => {
        activeWrites += 1;
        maxWrites = Math.max(maxWrites, activeWrites);
        writeHook?.(path);
        try {
          if (ioDelayMs > 0) {
            await tick(ioDelayMs);
          }
          await origWrite(path, content);
        } finally {
          activeWrites -= 1;
        }
      };

      return {
        dispose: () => containers.shutdown(),
        getMaxReadConcurrency: () => maxReads,
        getMaxWriteConcurrency: () => maxWrites,
        listedDirectories,
        onWrite(cb) {
          writeHook = cb;
        },
        resetMetrics() {
          maxReads = 0;
          maxWrites = 0;
          listedDirectories.length = 0;
        },
        sandbox: container,
        setIoDelayMs(ms) {
          ioDelayMs = ms;
        },
      };
    },
  ],
  [
    "virtual",
    async () => {
      const sandbox = createVirtualSandbox();
      const { fs } = sandbox.bash;

      let ioDelayMs = 0;
      let activeReads = 0;
      let maxReads = 0;
      let activeWrites = 0;
      let maxWrites = 0;
      let writeHook: ((path: string) => void) | undefined;
      const listedDirectories: string[] = [];

      const origReaddir = fs.readdir.bind(fs);
      const origRead = fs.readFileBuffer.bind(fs);
      const origWrite = fs.writeFile.bind(fs);

      fs.readdir = (path) => {
        listedDirectories.push(path);
        return origReaddir(path);
      };
      fs.readFileBuffer = async (path) => {
        activeReads += 1;
        maxReads = Math.max(maxReads, activeReads);
        try {
          if (ioDelayMs > 0) {
            await tick(ioDelayMs);
          }
          return await origRead(path);
        } finally {
          activeReads -= 1;
        }
      };
      fs.writeFile = async (path, content, options) => {
        activeWrites += 1;
        maxWrites = Math.max(maxWrites, activeWrites);
        writeHook?.(path);
        try {
          if (ioDelayMs > 0) {
            await tick(ioDelayMs);
          }
          await origWrite(path, content, options);
        } finally {
          activeWrites -= 1;
        }
      };

      return {
        dispose: () => Promise.resolve(),
        getMaxReadConcurrency: () => maxReads,
        getMaxWriteConcurrency: () => maxWrites,
        listedDirectories,
        onWrite(cb) {
          writeHook = cb;
        },
        resetMetrics() {
          maxReads = 0;
          maxWrites = 0;
          listedDirectories.length = 0;
        },
        sandbox,
        setIoDelayMs(ms) {
          ioDelayMs = ms;
        },
      };
    },
  ],
];

function spawnLocalProcess(
  argv: string[],
  signal?: AbortSignal
): SandboxPipedProcess {
  const [command, ...args] = argv;
  if (command === undefined) {
    throw new Error("empty command");
  }
  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = new Promise<{ readonly exitCode: number }>((resolveExit) => {
    child.once("error", () => resolveExit({ exitCode: 1 }));
    child.once("close", (code, sig) =>
      resolveExit({ exitCode: code ?? (sig === null ? 1 : 128) })
    );
  });
  const onAbort = (): void => {
    child.kill("SIGTERM");
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  exited.finally(() => {
    signal?.removeEventListener("abort", onAbort);
  });
  const proc: SandboxPipedProcess = {
    get exitCode() {
      return child.exitCode;
    },
    exited,
    kill(killSignal) {
      return child.kill(killSignal as NodeJS.Signals | number | undefined);
    },
    get killed() {
      return child.killed;
    },
    off(event, listener) {
      child.off(event, listener as (...args: unknown[]) => void);
      return proc;
    },
    on(event, listener) {
      child.on(event, listener as (...args: unknown[]) => void);
      return proc;
    },
    once(event, listener) {
      child.once(event, listener as (...args: unknown[]) => void);
      return proc;
    },
    removeListener(event, listener) {
      child.removeListener(event, listener as (...args: unknown[]) => void);
      return proc;
    },
    stderr: child.stderr,
    stdin: child.stdin,
    stdout: child.stdout,
  };
  return proc;
}

describe.each(HARDENED_SANDBOXES)(
  "hardened copyIn and copyOut on a %s sandbox",
  (_name, create) => {
    it("enforces bounded concurrency, file/byte limits, cancellation, and prunes excluded directories before listing", async () => {
      const fixture = await create();
      onTestFinished(() => fixture.dispose());
      const { sandbox } = fixture;
      const base = sandbox.workingDirectory;

      const batch: Record<string, string> = {};
      for (let i = 0; i < 8; i += 1) {
        batch[`batch/file-${String(i)}.txt`] = `payload-${String(i)}`;
      }

      fixture.setIoDelayMs(15);
      fixture.resetMetrics();
      await sandbox.files.copyIn(batch, { concurrency: 2 });
      expect(
        fixture.getMaxWriteConcurrency(),
        "copyIn caps in-flight writes at concurrency=2"
      ).toBe(2);

      fixture.resetMetrics();
      const batchOut = await sandbox.files.copyOut("batch", { concurrency: 2 });
      expect(
        fixture.getMaxReadConcurrency(),
        "copyOut caps in-flight reads at concurrency=2"
      ).toBe(2);
      expect(Object.keys(batchOut).length, "all batch files copied out").toBe(
        8
      );

      fixture.setIoDelayMs(0);

      await expect(
        sandbox.files.copyIn({ "a.txt": "1", "b.txt": "2" }, { maxFiles: 1 }),
        "copyIn enforces maxFiles"
      ).rejects.toMatchObject({ code: "invalid_contract" });

      await expect(
        sandbox.files.copyIn(
          { "a.txt": "1234", "b.txt": "5678" },
          { maxBytes: 5 }
        ),
        "copyIn enforces maxBytes"
      ).rejects.toMatchObject({ code: "invalid_contract" });

      await expect(
        sandbox.files.copyIn({}, { concurrency: 0 }),
        "copyIn rejects non-positive concurrency"
      ).rejects.toMatchObject({ code: "invalid_contract" });

      await expect(
        sandbox.files.copyOut("batch", { maxFiles: 3 }),
        "copyOut directory enforces maxFiles"
      ).rejects.toMatchObject({ code: "invalid_contract" });

      await expect(
        sandbox.files.copyOut("batch", { maxBytes: 16 }),
        "copyOut directory enforces maxBytes"
      ).rejects.toMatchObject({ code: "invalid_contract" });

      await expect(
        sandbox.files.copyOut("batch/file-0.txt", { maxFiles: 0 }),
        "copyOut single file enforces maxFiles"
      ).rejects.toMatchObject({ code: "invalid_contract" });

      await expect(
        sandbox.files.copyOut("batch/file-0.txt", { maxBytes: 2 }),
        "copyOut single file enforces maxBytes"
      ).rejects.toMatchObject({ code: "invalid_contract" });

      const aborted = new AbortController();
      aborted.abort();
      await expect(
        sandbox.files.copyIn(
          { "cancelled.txt": "x" },
          { signal: aborted.signal }
        ),
        "pre-aborted copyIn"
      ).rejects.toMatchObject({ code: "cancelled" });
      await expect(
        sandbox.files.copyOut("batch", { signal: aborted.signal }),
        "pre-aborted copyOut"
      ).rejects.toMatchObject({ code: "cancelled" });

      const midFlight = new AbortController();
      let writesStarted = 0;
      fixture.setIoDelayMs(10);
      fixture.onWrite?.(() => {
        writesStarted += 1;
        if (writesStarted === 1) {
          midFlight.abort();
        }
      });
      await expect(
        sandbox.files.copyIn(
          {
            "mid/1.txt": "1",
            "mid/2.txt": "2",
            "mid/3.txt": "3",
            "mid/4.txt": "4",
          },
          { concurrency: 1, signal: midFlight.signal }
        ),
        "mid-flight abort stops remaining copyIn entries"
      ).rejects.toMatchObject({ code: "cancelled" });
      expect(writesStarted, "stopped after abort").toBe(1);
      fixture.onWrite?.(undefined);
      fixture.setIoDelayMs(0);

      await sandbox.files.copyIn({
        "project/keep.txt": "kept",
        "project/node_modules/pkg/nested/index.js": "dep",
        "project/src/generated/deep/out.ts": "gen",
        "project/src/index.ts": "export const ok = true;",
        "project/tmp/cache.tmp": "scratch",
      });

      fixture.resetMetrics();
      const pruned = await sandbox.files.copyOut("project", {
        exclude: ["node_modules", "*.tmp", "src/generated"],
      });

      expect(
        Object.keys(pruned).sort(),
        "copyOut returns only non-excluded files"
      ).toEqual([`${base}/project/keep.txt`, `${base}/project/src/index.ts`]);
      expect(decode(pruned[`${base}/project/keep.txt`]), "kept content").toBe(
        "kept"
      );

      expect(
        fixture.listedDirectories.some((dir) => dir.includes("node_modules")),
        "excluded node_modules directory is never walked"
      ).toBe(false);
      expect(
        fixture.listedDirectories.some((dir) => dir.includes("src/generated")),
        "excluded src/generated directory is never walked"
      ).toBe(false);
      expect(
        fixture.listedDirectories,
        "non-excluded directories are walked"
      ).toContain(`${base}/project/src`);
    });
  }
);

describe("directory archive transfer", () => {
  it("streams directories in and out over piped tar, preserving executable bits, exclusions, and byte limits", async () => {
    const root = await makeTempDir("sandbox-tar-stream-");
    const hostSrc = join(root, "host-src");
    const guestWorkdir = join(root, "guest-work");
    const hostOut = join(root, "host-out");
    const bigSrc = join(root, "big-src");
    await mkdir(guestWorkdir, { recursive: true });

    await mkdir(join(hostSrc, "bin"), { recursive: true });
    await mkdir(join(hostSrc, "src/generated"), { recursive: true });
    await mkdir(join(hostSrc, "node_modules/dep"), { recursive: true });
    await writeFile(join(hostSrc, "bin/run.sh"), "#!/bin/sh\necho ok\n");
    await chmod(join(hostSrc, "bin/run.sh"), 0o755);
    await writeFile(join(hostSrc, "src/app.ts"), "export const app = 1;\n");
    await writeFile(join(hostSrc, "src/generated/out.js"), "generated");
    await writeFile(join(hostSrc, "node_modules/dep/index.js"), "dep");
    await writeFile(join(hostSrc, "scratch.tmp"), "ignore");

    const spawnedArgvs: string[][] = [];
    const containers = createContainers({
      defaults: { workdir: guestWorkdir },
      driver: createFakeDriver({
        spawn: (argv, options) => {
          spawnedArgvs.push(argv);
          return spawnLocalProcess(argv, options.signal);
        },
      }),
      instanceLabel: "tar-stream",
    });
    onTestFinished(() => containers.shutdown());
    const container = await containers.start({});

    const materialize = createArchiveMaterializer({
      exclude: ["node_modules", "*.tmp", "src/generated"],
    });
    await materialize(container, { source: hostSrc, target: "app" });

    expect(
      spawnedArgvs.length,
      "transferDirectoryIn used streaming piped tar"
    ).toBe(1);
    const guestScript = join(guestWorkdir, "app/bin/run.sh");
    expect(
      await readFile(guestScript, "utf8"),
      "executable script transferred"
    ).toBe("#!/bin/sh\necho ok\n");
    await expect(
      access(guestScript, constants.X_OK),
      "executable permission bit preserved in guest"
    ).resolves.toBeUndefined();
    expect(
      await readFile(join(guestWorkdir, "app/src/app.ts"), "utf8"),
      "source file transferred"
    ).toBe("export const app = 1;\n");
    await expect(
      lstat(join(guestWorkdir, "app/node_modules")),
      "node_modules excluded from tar stream"
    ).rejects.toThrow();
    await expect(
      lstat(join(guestWorkdir, "app/scratch.tmp")),
      "*.tmp excluded from tar stream"
    ).rejects.toThrow();
    await expect(
      lstat(join(guestWorkdir, "app/src/generated")),
      "src/generated excluded from tar stream"
    ).rejects.toThrow();

    await writeFile(join(guestWorkdir, "app/result.txt"), "built");
    await writeFile(join(guestWorkdir, "app/debug.tmp"), "skip-me");

    await transferDirectoryOut(container, "app", hostOut, {
      exclude: ["*.tmp"],
    });
    expect(
      spawnedArgvs.length,
      "transferDirectoryOut used streaming piped tar"
    ).toBe(2);
    expect(
      await readFile(join(hostOut, "result.txt"), "utf8"),
      "guest output streamed back to host"
    ).toBe("built");
    await expect(
      access(join(hostOut, "bin/run.sh"), constants.X_OK),
      "executable bit preserved on stream out"
    ).resolves.toBeUndefined();
    await expect(
      lstat(join(hostOut, "debug.tmp")),
      "*.tmp excluded on stream out"
    ).rejects.toThrow();

    await mkdir(bigSrc, { recursive: true });
    await writeFile(join(bigSrc, "random.bin"), randomBytes(65_536));
    await expect(
      transferDirectoryIn(container, bigSrc, "big", { maxBytes: 1024 }),
      "streamTarIn enforces maxBytes"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    const guestBig = join(guestWorkdir, "guest-big");
    await mkdir(guestBig, { recursive: true });
    await writeFile(join(guestBig, "random.bin"), randomBytes(65_536));
    await expect(
      transferDirectoryOut(container, "guest-big", join(root, "big-out"), {
        maxBytes: 1024,
      }),
      "streamTarOut enforces maxBytes"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    // Highly compressible zero-filled files compress well below 1 KiB in gzip
    // yet must still trip uncompressed maxBytes in both streaming directions.
    const compressibleSrc = join(root, "compressible-src");
    await mkdir(compressibleSrc, { recursive: true });
    await writeFile(
      join(compressibleSrc, "zeros.bin"),
      new Uint8Array(262_144)
    );
    await expect(
      transferDirectoryIn(container, compressibleSrc, "zeros-in", {
        maxBytes: 4096,
      }),
      "streamTarIn enforces uncompressed maxBytes against compressible payloads"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    const guestCompressible = join(guestWorkdir, "guest-zeros");
    await mkdir(guestCompressible, { recursive: true });
    await writeFile(
      join(guestCompressible, "zeros.bin"),
      new Uint8Array(262_144)
    );
    await expect(
      transferDirectoryOut(container, "guest-zeros", join(root, "zeros-out"), {
        maxBytes: 4096,
      }),
      "streamTarOut enforces uncompressed maxBytes against gzip-compressible payloads"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    // Guest archive containing a symlink must be rejected without materializing
    // the unsafe entry on the host.
    const guestUnsafe = join(guestWorkdir, "guest-unsafe");
    const unsafeOut = join(root, "unsafe-out");
    await mkdir(guestUnsafe, { recursive: true });
    await symlink("/etc/hosts", join(guestUnsafe, "evil-link"));
    await expect(
      transferDirectoryOut(container, "guest-unsafe", unsafeOut),
      "streamTarOut rejects symlinks in guest archives"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    await expect(
      lstat(join(unsafeOut, "evil-link")),
      "rejected symlink is never created on host"
    ).rejects.toThrow();

    const singleFile = join(root, "file.txt");
    await writeFile(singleFile, "not a dir");
    await expect(
      transferDirectoryIn(container, singleFile, "app"),
      "non-directory hostDir rejected"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      transferDirectoryIn(container, hostSrc, "aborted", {
        signal: aborted.signal,
      }),
      "aborted transferDirectoryIn"
    ).rejects.toMatchObject({ code: "cancelled" });
    await expect(
      transferDirectoryOut(container, "app", join(root, "aborted-out"), {
        signal: aborted.signal,
      }),
      "aborted transferDirectoryOut"
    ).rejects.toMatchObject({ code: "cancelled" });
  });

  it.each([
    [
      "container without spawn",
      async () => {
        const containers = createContainers({
          driver: createFakeDriver({ spawn: false }),
          instanceLabel: "fallback",
        });
        const container = await containers.start({});
        return {
          dispose: () => containers.shutdown(),
          sandbox: container,
        };
      },
    ],
    [
      "virtual sandbox",
      () =>
        Promise.resolve({
          dispose: () => Promise.resolve(),
          sandbox: createVirtualSandbox(),
        }),
    ],
  ] as const)(
    "falls back to copyIn/copyOut on a %s with exclusions, limits, and clean round-trip",
    async (_label, create) => {
      const { dispose, sandbox } = await create();
      onTestFinished(() => dispose());

      const root = await makeTempDir("sandbox-transfer-fallback-");
      const hostSrc = join(root, "src");
      const hostOut = join(root, "out");

      await mkdir(join(hostSrc, "nested"), { recursive: true });
      await mkdir(join(hostSrc, "node_modules/pkg"), { recursive: true });
      await mkdir(join(hostSrc, "src/generated"), { recursive: true });
      await writeFile(join(hostSrc, "hello.txt"), "hello world");
      await writeFile(
        join(hostSrc, "nested/data.bin"),
        new Uint8Array([9, 8, 7])
      );
      await writeFile(join(hostSrc, "scratch.tmp"), "skip");
      await writeFile(join(hostSrc, "node_modules/pkg/index.js"), "skip");
      await writeFile(join(hostSrc, "src/generated/out.ts"), "skip");

      await transferDirectoryIn(sandbox, hostSrc, "app", {
        exclude: ["node_modules", "*.tmp", "src/generated"],
      });

      const inSandbox = await sandbox.files.copyOut("app");
      expect(
        Object.keys(inSandbox).sort(),
        "fallback transferDirectoryIn copies only non-excluded files"
      ).toEqual([
        `${sandbox.workingDirectory}/app/hello.txt`,
        `${sandbox.workingDirectory}/app/nested/data.bin`,
      ]);
      expect(
        decode(inSandbox[`${sandbox.workingDirectory}/app/hello.txt`]),
        "transferred text matches"
      ).toBe("hello world");

      await sandbox.files.writeFile("app/output.txt", "from-sandbox");
      await sandbox.files.writeFile("app/trace.log", "ignored-log");

      await transferDirectoryOut(sandbox, "app", hostOut, {
        exclude: ["*.log"],
      });

      expect(
        await readFile(join(hostOut, "hello.txt"), "utf8"),
        "round-tripped text file"
      ).toBe("hello world");
      expect(
        new Uint8Array(await readFile(join(hostOut, "nested/data.bin"))),
        "round-tripped binary file"
      ).toEqual(new Uint8Array([9, 8, 7]));
      expect(
        await readFile(join(hostOut, "output.txt"), "utf8"),
        "sandbox-written file transferred out"
      ).toBe("from-sandbox");
      await expect(
        lstat(join(hostOut, "trace.log")),
        "excluded *.log omitted on transferDirectoryOut"
      ).rejects.toThrow();

      await expect(
        transferDirectoryIn(sandbox, hostSrc, "limited", {
          exclude: ["node_modules", "*.tmp", "src/generated"],
          maxFiles: 1,
        }),
        "fallback transferDirectoryIn enforces maxFiles"
      ).rejects.toMatchObject({ code: "invalid_contract" });

      await expect(
        transferDirectoryIn(sandbox, hostSrc, "limited", {
          exclude: ["node_modules", "*.tmp", "src/generated"],
          maxBytes: 4,
        }),
        "fallback transferDirectoryIn enforces maxBytes"
      ).rejects.toMatchObject({ code: "invalid_contract" });
      await expect(
        sandbox.files.copyOut("limited"),
        "maxBytes failure writes no files to sandbox"
      ).rejects.toThrow();

      const outsideDir = join(root, "outside-dir");
      const outsideFile = join(root, "outside-file.txt");
      await mkdir(outsideDir, { recursive: true });
      await writeFile(outsideFile, "untouched");

      const symlinkDirOut = join(root, "out-symlink-dir");
      await mkdir(symlinkDirOut, { recursive: true });
      await symlink(outsideDir, join(symlinkDirOut, "nested"));
      await expect(
        transferDirectoryOut(sandbox, "app", symlinkDirOut),
        "fallback transferDirectoryOut rejects pre-existing symlinked subdirectory"
      ).rejects.toMatchObject({ code: "invalid_contract" });
      await expect(
        lstat(join(outsideDir, "data.bin")),
        "symlinked subdirectory target was not written"
      ).rejects.toThrow();

      const symlinkFileOut = join(root, "out-symlink-file");
      await mkdir(symlinkFileOut, { recursive: true });
      await symlink(outsideFile, join(symlinkFileOut, "hello.txt"));
      await expect(
        transferDirectoryOut(sandbox, "app", symlinkFileOut),
        "fallback transferDirectoryOut rejects pre-existing symlinked destination file"
      ).rejects.toMatchObject({ code: "invalid_contract" });
      expect(
        await readFile(outsideFile, "utf8"),
        "symlinked leaf target remained untouched"
      ).toBe("untouched");

      await expect(
        transferDirectoryOut(sandbox, "app", join(root, "out-maxfiles"), {
          maxFiles: 1,
        }),
        "fallback transferDirectoryOut enforces maxFiles"
      ).rejects.toMatchObject({ code: "invalid_contract" });

      await expect(
        transferDirectoryOut(sandbox, "app", join(root, "out-maxbytes"), {
          maxBytes: 4,
        }),
        "fallback transferDirectoryOut enforces maxBytes"
      ).rejects.toMatchObject({ code: "invalid_contract" });
    }
  );

  it("pauses streaming archive writes when destination stdin signals backpressure", async () => {
    const root = await makeTempDir("sandbox-tar-backpressure-");
    const hostSrc = join(root, "host-src");
    const guestWorkdir = join(root, "guest-work");
    await mkdir(hostSrc, { recursive: true });
    await mkdir(guestWorkdir, { recursive: true });
    await writeFile(join(hostSrc, "payload.bin"), randomBytes(256 * 1024));

    let backpressureWaits = 0;
    let writesWhilePaused = 0;
    let paused = false;

    const driver = createFakeDriver({
      spawn: (command, options) => {
        const inner = spawnLocalProcess(command, options.signal);
        const rawStdin = inner.stdin as unknown as NodeJS.WritableStream & {
          write: (chunk: string | Uint8Array) => boolean;
        };
        const originalWrite = rawStdin.write.bind(rawStdin);
        let first = true;
        rawStdin.write = (chunk: string | Uint8Array): boolean => {
          if (paused) {
            writesWhilePaused += 1;
          }
          originalWrite(chunk);
          if (first) {
            first = false;
            paused = true;
            backpressureWaits += 1;
            setTimeout(() => {
              paused = false;
              rawStdin.emit("drain");
            }, 15);
            return false;
          }
          return true;
        };
        return inner;
      },
    });
    const containers = createContainers({
      driver,
      instanceLabel: "tar-backpressure",
    });
    onTestFinished(() => containers.shutdown());
    const container = await containers.start({});

    await transferDirectoryIn(container, hostSrc, guestWorkdir);
    expect(backpressureWaits, "backpressure path exercised").toBe(1);
    expect(
      writesWhilePaused,
      "producer paused while stdin waited for drain"
    ).toBe(0);
    expect(
      (await readFile(join(guestWorkdir, "payload.bin"))).byteLength,
      "full payload extracted cleanly after drain"
    ).toBe(256 * 1024);

    // Stdin that signals backpressure (write() === false) without once/off must fail fast.
    const unsupportedDriver = createFakeDriver({
      spawn: (command, options) => {
        const inner = spawnLocalProcess(command, options.signal);
        return {
          ...inner,
          stdin: {
            destroy: () => inner.stdin,
            destroyed: false,
            end: () => {
              inner.stdin.end();
              return inner.stdin;
            },
            write: () => false,
          },
        };
      },
    });
    const unsupportedContainers = createContainers({
      driver: unsupportedDriver,
      instanceLabel: "tar-backpressure-unsupported",
    });
    onTestFinished(() => unsupportedContainers.shutdown());
    const unsupportedContainer = await unsupportedContainers.start({});
    await expect(
      transferDirectoryIn(unsupportedContainer, hostSrc, guestWorkdir),
      "non-drainable stdin signaling backpressure rejects instead of buffering unboundedly"
    ).rejects.toMatchObject({ code: "unsupported" });
  });
});
