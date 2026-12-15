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
import { PassThrough } from "node:stream";
import { createGzip, gzipSync } from "node:zlib";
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

    const buildTarBlock = (
      name: string,
      typeFlag: string,
      size: number,
      mode: number
    ): Uint8Array => {
      const block = new Uint8Array(512);
      const enc = new TextEncoder();
      block.set(enc.encode(name).subarray(0, 100), 0);
      block.set(enc.encode(`${mode.toString(8).padStart(7, "0")}\0`), 100);
      block.set(enc.encode("0000000\0"), 108);
      block.set(enc.encode("0000000\0"), 116);
      block.set(enc.encode(`${size.toString(8).padStart(11, "0")}\0`), 124);
      block.set(enc.encode("00000000000\0"), 136);
      block.fill(0x20, 148, 156);
      block[156] = typeFlag.charCodeAt(0);
      block.set(enc.encode("ustar\0"), 257);
      block.set(enc.encode("00"), 263);
      let sum = 0;
      for (let i = 0; i < 512; i += 1) {
        sum += block[i] ?? 0;
      }
      block.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
      return block;
    };
    const padTar = (data: Uint8Array): Uint8Array => {
      const rem = data.byteLength % 512;
      if (rem === 0) {
        return data;
      }
      const padded = new Uint8Array(data.byteLength + (512 - rem));
      padded.set(data);
      return padded;
    };
    const concatBytes = (parts: readonly Uint8Array[]): Uint8Array => {
      const total = parts.reduce((n, p) => n + p.byteLength, 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.byteLength;
      }
      return out;
    };
    const spawnSyntheticTar = (gzBytes: Uint8Array, holdOpen = false) => {
      let killed = false;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const stdin = new PassThrough();
      const exited = Promise.withResolvers<{ readonly exitCode: number }>();
      stdout.write(gzBytes);
      if (!holdOpen) {
        stdout.end();
        stderr.end();
        exited.resolve({ exitCode: 0 });
      }
      const proc: SandboxPipedProcess = {
        get exitCode() {
          return killed ? 143 : 0;
        },
        exited: exited.promise,
        kill() {
          killed = true;
          stdout.end();
          stderr.end();
          exited.resolve({ exitCode: 143 });
          return true;
        },
        get killed() {
          return killed;
        },
        off() {
          return proc;
        },
        on() {
          return proc;
        },
        once() {
          return proc;
        },
        removeListener() {
          return proc;
        },
        stderr,
        stdin,
        stdout,
      };
      return {
        killed: () => killed,
        proc,
      };
    };

    const longName = `${"a".repeat(105)} `;
    const longNameBytes = new TextEncoder().encode(`${longName}\0`);
    const filePayload = new TextEncoder().encode("spaced");
    const validSyntheticTar = gzipSync(
      concatBytes([
        buildTarBlock("private-dir/", "5", 0, 0o700),
        buildTarBlock("private-dir/secret-zero.txt", "0", 0, 0o000),
        buildTarBlock("././@LongLink", "L", longNameBytes.byteLength, 0o644),
        padTar(longNameBytes),
        buildTarBlock("truncated-name", "0", filePayload.byteLength, 0o644),
        padTar(filePayload),
        new Uint8Array(1024),
      ])
    );
    const synthContainers = createContainers({
      driver: createFakeDriver({
        spawn: () => spawnSyntheticTar(validSyntheticTar).proc,
      }),
      instanceLabel: "synth-tar-modes",
    });
    onTestFinished(() => synthContainers.shutdown());
    const synthContainer = await synthContainers.start({});
    const modesOut = join(root, "modes-out");
    await transferDirectoryOut(synthContainer, "src", modesOut);
    if (process.platform !== "win32") {
      const dirInfo = await lstat(join(modesOut, "private-dir"));
      const zeroInfo = await lstat(
        join(modesOut, "private-dir/secret-zero.txt")
      );
      // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode mask verifies preserved directory and file permissions.
      expect(dirInfo.mode & 0o777, "private directory keeps 0o700").toBe(0o700);
      // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode mask verifies preserved mode-zero file permissions.
      expect(zeroInfo.mode & 0o777, "mode-zero file keeps 0o000").toBe(0o000);
      await chmod(join(modesOut, "private-dir/secret-zero.txt"), 0o600);
    }
    expect(
      await readFile(join(modesOut, longName), "utf8"),
      "GNU longname preserves trailing space"
    ).toBe("spaced");

    const hugePaxTar = gzipSync(
      concatBytes([
        buildTarBlock("pax-bomb", "x", 128 * 1024, 0o644),
        new Uint8Array(128 * 1024),
        new Uint8Array(1024),
      ])
    );
    let paxKilled = () => false;
    const paxContainers = createContainers({
      driver: createFakeDriver({
        spawn: () => {
          const spawned = spawnSyntheticTar(hugePaxTar, true);
          paxKilled = spawned.killed;
          return spawned.proc;
        },
      }),
      instanceLabel: "synth-pax-bomb",
    });
    onTestFinished(() => paxContainers.shutdown());
    const paxContainer = await paxContainers.start({});
    await expect(
      transferDirectoryOut(paxContainer, "src", join(root, "pax-out")),
      "oversized PAX metadata is rejected without deadlock"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    expect(paxKilled(), "guest killed on extraction error").toBe(true);

    const trailingBombTar = gzipSync(
      concatBytes([new Uint8Array(1024), new Uint8Array(128 * 1024)])
    );
    const trailingContainers = createContainers({
      driver: createFakeDriver({
        spawn: () => spawnSyntheticTar(trailingBombTar).proc,
      }),
      instanceLabel: "synth-trailing-bomb",
    });
    onTestFinished(() => trailingContainers.shutdown());
    const trailingContainer = await trailingContainers.start({});
    await expect(
      transferDirectoryOut(
        trailingContainer,
        "src",
        join(root, "trailing-out")
      ),
      "excess trailing data after tar EOF is rejected"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    if (process.platform !== "win32") {
      const swapOut = join(root, "swap-out");
      const externalTarget = join(root, "external-chmod-target");
      await mkdir(externalTarget, { mode: 0o755, recursive: true });
      await chmod(externalTarget, 0o755);
      const gzip = createGzip();
      const stderr = new PassThrough();
      const stdin = new PassThrough();
      const exited = Promise.withResolvers<{ readonly exitCode: number }>();
      let swapKilled = false;
      const swapProc: SandboxPipedProcess = {
        get exitCode() {
          return swapKilled ? 143 : 0;
        },
        exited: exited.promise,
        kill() {
          swapKilled = true;
          gzip.destroy();
          stderr.end();
          exited.resolve({ exitCode: 143 });
          return true;
        },
        get killed() {
          return swapKilled;
        },
        off() {
          return swapProc;
        },
        on() {
          return swapProc;
        },
        once() {
          return swapProc;
        },
        removeListener() {
          return swapProc;
        },
        stderr,
        stdin,
        stdout: gzip,
      };
      const swapContainers = createContainers({
        driver: createFakeDriver({ spawn: () => swapProc }),
        instanceLabel: "synth-dir-symlink-swap",
      });
      onTestFinished(() => swapContainers.shutdown());
      const swapContainer = await swapContainers.start({});
      const transferPromise = transferDirectoryOut(
        swapContainer,
        "src",
        swapOut
      );
      gzip.write(buildTarBlock("swapped-dir/", "5", 0, 0o700));
      gzip.flush();
      const swappedPath = join(swapOut, "swapped-dir");
      let swappedExists = false;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        try {
          await lstat(swappedPath);
          swappedExists = true;
          break;
        } catch {
          await tick(5);
        }
      }
      expect(
        swappedExists,
        "extracted directory exists before mid-extraction symlink swap"
      ).toBe(true);
      await rm(swappedPath, { force: true, recursive: true });
      await symlink(externalTarget, swappedPath);
      gzip.end(new Uint8Array(1024));
      stderr.end();
      exited.resolve({ exitCode: 0 });
      await expect(
        transferPromise,
        "mid-extraction directory symlink swap is rejected before chmod"
      ).rejects.toMatchObject({ code: "invalid_contract" });
      const targetInfo = await lstat(externalTarget);
      // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode mask verifies external directory permissions were not modified.
      const targetMode = targetInfo.mode & 0o777;
      expect(targetMode, "external target directory mode unchanged").toBe(
        0o755
      );

      const fifoOut = join(root, "fifo-out");
      await mkdir(fifoOut, { recursive: true });
      const fifoPath = join(fifoOut, "pipe.txt");
      const mkfifoExit = await new Promise<number | null>((resolveExit) => {
        const child = spawn("mkfifo", [fifoPath], { stdio: "ignore" });
        child.once("error", () => resolveExit(null));
        child.once("close", (code) => resolveExit(code));
      });
      if (mkfifoExit === 0) {
        const fifoPayload = new TextEncoder().encode("hi");
        const fifoTar = gzipSync(
          concatBytes([
            buildTarBlock("pipe.txt", "0", fifoPayload.byteLength, 0o644),
            padTar(fifoPayload),
            new Uint8Array(1024),
          ])
        );
        const fifoContainers = createContainers({
          driver: createFakeDriver({
            spawn: () => spawnSyntheticTar(fifoTar).proc,
          }),
          instanceLabel: "synth-fifo-dest",
        });
        onTestFinished(() => fifoContainers.shutdown());
        const fifoContainer = await fifoContainers.start({});
        await expect(
          transferDirectoryOut(fifoContainer, "src", fifoOut),
          "pre-existing FIFO destination rejects without blocking"
        ).rejects.toMatchObject({ code: "invalid_contract" });
      }
    }

    const fractionalPaxRecord = new TextEncoder().encode("13 size=10.5\n");
    const fractionalPaxTar = gzipSync(
      concatBytes([
        buildTarBlock("pax-frac", "x", fractionalPaxRecord.byteLength, 0o644),
        padTar(fractionalPaxRecord),
        buildTarBlock("frac.txt", "0", 10, 0o644),
        new Uint8Array(512),
        new Uint8Array(1024),
      ])
    );
    const fracContainers = createContainers({
      driver: createFakeDriver({
        spawn: () => spawnSyntheticTar(fractionalPaxTar).proc,
      }),
      instanceLabel: "synth-pax-frac",
    });
    onTestFinished(() => fracContainers.shutdown());
    const fracContainer = await fracContainers.start({});
    await expect(
      transferDirectoryOut(fracContainer, "src", join(root, "frac-out")),
      "fractional PAX size is rejected"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    const partialPayload = new TextEncoder().encode("ok");
    const partialHeaderTar = gzipSync(
      concatBytes([
        buildTarBlock("ok.txt", "0", partialPayload.byteLength, 0o644),
        padTar(partialPayload),
        buildTarBlock("cut.txt", "0", 5, 0o644).subarray(0, 200),
      ])
    );
    const partialContainers = createContainers({
      driver: createFakeDriver({
        spawn: () => spawnSyntheticTar(partialHeaderTar).proc,
      }),
      instanceLabel: "synth-partial-header",
    });
    onTestFinished(() => partialContainers.shutdown());
    const partialContainer = await partialContainers.start({});
    await expect(
      transferDirectoryOut(partialContainer, "src", join(root, "partial-out")),
      "buffered partial tar header at gzip EOF is rejected"
    ).rejects.toMatchObject({ code: "invalid_contract" });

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

  it("blocks tar bombs, malformed PAX, absolute root paths, read-only dirs, guest exclude bypass, and SIGTERM-ignoring guests", async () => {
    const root = await makeTempDir("sandbox-tar-hardening-");
    const enc = new TextEncoder();
    const buildTarBlock = (
      name: string,
      typeFlag: string,
      size: number,
      mode: number
    ): Uint8Array => {
      const block = new Uint8Array(512);
      block.set(enc.encode(name).subarray(0, 100), 0);
      block.set(enc.encode(`${mode.toString(8).padStart(7, "0")}\0`), 100);
      block.set(enc.encode("0000000\0"), 108);
      block.set(enc.encode("0000000\0"), 116);
      block.set(enc.encode(`${size.toString(8).padStart(11, "0")}\0`), 124);
      block.set(enc.encode("00000000000\0"), 136);
      block.fill(0x20, 148, 156);
      block[156] = typeFlag.charCodeAt(0);
      block.set(enc.encode("ustar\0"), 257);
      block.set(enc.encode("00"), 263);
      let sum = 0;
      for (let i = 0; i < 512; i += 1) {
        sum += block[i] ?? 0;
      }
      block.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
      return block;
    };
    const padTar = (data: Uint8Array): Uint8Array => {
      const rem = data.byteLength % 512;
      if (rem === 0) {
        return data;
      }
      const padded = new Uint8Array(data.byteLength + (512 - rem));
      padded.set(data);
      return padded;
    };
    const concatBytes = (parts: readonly Uint8Array[]): Uint8Array => {
      const total = parts.reduce((n, p) => n + p.byteLength, 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.byteLength;
      }
      return out;
    };
    const runSynth = async (
      gzBytes: Uint8Array,
      outName: string,
      options?: Parameters<typeof transferDirectoryOut>[3],
      killBehavior?: "ignore-sigterm"
    ) => {
      const signals: (string | number | undefined)[] = [];
      const containers = createContainers({
        driver: createFakeDriver({
          spawn: () => {
            const stdout = new PassThrough();
            const stderr = new PassThrough();
            const stdin = new PassThrough();
            const exited = Promise.withResolvers<{
              readonly exitCode: number;
            }>();
            let killed = false;
            stdout.write(gzBytes);
            if (killBehavior !== "ignore-sigterm") {
              stdout.end();
              stderr.end();
              exited.resolve({ exitCode: 0 });
            }
            const proc: SandboxPipedProcess = {
              get exitCode() {
                return killed ? 137 : 0;
              },
              exited: exited.promise,
              kill(sig) {
                signals.push(sig);
                if (killBehavior === "ignore-sigterm" && sig !== "SIGKILL") {
                  return true;
                }
                killed = true;
                stdout.end();
                stderr.end();
                exited.resolve({ exitCode: 137 });
                return true;
              },
              get killed() {
                return killed;
              },
              off() {
                return proc;
              },
              on() {
                return proc;
              },
              once() {
                return proc;
              },
              removeListener() {
                return proc;
              },
              stderr,
              stdin,
              stdout,
            };
            return proc;
          },
        }),
        instanceLabel: `tar-${outName}`,
      });
      onTestFinished(() => containers.shutdown());
      const container = await containers.start({});
      return {
        outDir: join(root, outName),
        run: () =>
          transferDirectoryOut(container, "src", join(root, outName), options),
        signals,
      };
    };

    const nonZeroDir = await runSynth(
      gzipSync(
        concatBytes([
          buildTarBlock("bomb-dir/", "5", 4096, 0o755),
          new Uint8Array(4096),
          new Uint8Array(1024),
        ])
      ),
      "nonzero-dir"
    );
    await expect(
      nonZeroDir.run(),
      "directory with non-zero size rejected"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    const manyEmptyPax = await runSynth(
      gzipSync(
        concatBytes([
          ...Array.from({ length: 300 }, (_, i) =>
            buildTarBlock(`p${String(i)}`, "x", 0, 0o644)
          ),
          new Uint8Array(1024),
        ])
      ),
      "pax-flood",
      { maxFiles: 2 }
    );
    await expect(
      manyEmptyPax.run(),
      "zero-byte PAX header flood hits entry limit"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    const badPaxBytes = enc.encode("999 size=1");
    const badPax = await runSynth(
      gzipSync(
        concatBytes([
          buildTarBlock("bad-pax", "x", badPaxBytes.byteLength, 0o644),
          padTar(badPaxBytes),
          buildTarBlock("ok.txt", "0", 0, 0o644),
          new Uint8Array(1024),
        ])
      ),
      "bad-pax"
    );
    await expect(
      badPax.run(),
      "malformed PAX record fails closed"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    const rootSlash = await runSynth(
      gzipSync(
        concatBytes([buildTarBlock("/", "5", 0, 0o755), new Uint8Array(1024)])
      ),
      "root-slash"
    );
    await expect(
      rootSlash.run(),
      "absolute '/' tar entry rejected"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    const payload = enc.encode("kept");
    const excludedPayload = enc.encode("secret");
    const hostExcludeAndMode = await runSynth(
      gzipSync(
        concatBytes([
          buildTarBlock("ro-dir/", "5", 0, 0o555),
          buildTarBlock("ro-dir/keep.txt", "0", payload.byteLength, 0o644),
          padTar(payload),
          buildTarBlock(
            "ro-dir/leaked.tmp",
            "0",
            excludedPayload.byteLength,
            0o644
          ),
          padTar(excludedPayload),
          new Uint8Array(1024),
        ])
      ),
      "host-exclude-mode",
      { exclude: ["*.tmp"] }
    );
    await hostExcludeAndMode.run();
    expect(
      await readFile(
        join(hostExcludeAndMode.outDir, "ro-dir/keep.txt"),
        "utf8"
      ),
      "non-excluded file extracted"
    ).toBe("kept");
    await expect(
      lstat(join(hostExcludeAndMode.outDir, "ro-dir/leaked.tmp")),
      "host-side exclude blocks excluded entry even if guest emitted it"
    ).rejects.toThrow();
    if (process.platform !== "win32") {
      const roStat = await lstat(join(hostExcludeAndMode.outDir, "ro-dir"));
      // biome-ignore lint/suspicious/noBitwiseOperators: Verify extracted directory retains owner rwx (0o700) bits.
      expect(roStat.mode & 0o700, "extracted dir retains owner rwx").toBe(
        0o700
      );
    }

    const stubborn = await runSynth(
      gzipSync(
        concatBytes([buildTarBlock("/", "5", 0, 0o755), new Uint8Array(1024)])
      ),
      "sigkill-escalation",
      undefined,
      "ignore-sigterm"
    );
    await expect(
      stubborn.run(),
      "SIGTERM-ignoring guest is terminated via SIGKILL escalation"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    expect(stubborn.signals, "escalated from SIGTERM to SIGKILL").toEqual([
      "SIGTERM",
      "SIGKILL",
    ]);

    const smallPayload = enc.encode("x".repeat(100));
    const smallParts: Uint8Array[] = [];
    for (let i = 0; i < 500; i += 1) {
      smallParts.push(
        buildTarBlock(
          `small/f${String(i)}.txt`,
          "0",
          smallPayload.byteLength,
          0o644
        ),
        padTar(smallPayload)
      );
    }
    smallParts.push(new Uint8Array(1024));
    const manySmall = await runSynth(
      gzipSync(concatBytes(smallParts)),
      "many-small",
      { maxBytes: 60_000, maxFiles: 500 }
    );
    await manySmall.run();
    expect(
      await readFile(join(manySmall.outDir, "small/f499.txt"), "utf8"),
      "valid archive of many small files succeeds under tight maxBytes"
    ).toBe("x".repeat(100));

    const gnuHeader = new Uint8Array(512);
    const gnuBody = enc.encode("gnu-ok");
    gnuHeader.set(enc.encode("plain.txt"), 0);
    gnuHeader.set(enc.encode("0000644\0"), 100);
    gnuHeader.set(enc.encode("0000000\0"), 108);
    gnuHeader.set(enc.encode("0000000\0"), 116);
    gnuHeader.set(
      enc.encode(`${gnuBody.byteLength.toString(8).padStart(11, "0")}\0`),
      124
    );
    gnuHeader.set(enc.encode("00000000000\0"), 136);
    gnuHeader.fill(0x20, 148, 156);
    gnuHeader[156] = "0".charCodeAt(0);
    gnuHeader.set(enc.encode("ustar  \0"), 257);
    gnuHeader.set(enc.encode("12345678901\0"), 345);
    let gnuSum = 0;
    for (let i = 0; i < 512; i += 1) {
      gnuSum += gnuHeader[i] ?? 0;
    }
    gnuHeader.set(enc.encode(`${gnuSum.toString(8).padStart(6, "0")}\0 `), 148);
    const gnuOld = await runSynth(
      gzipSync(concatBytes([gnuHeader, padTar(gnuBody), new Uint8Array(1024)])),
      "gnu-oldgnu"
    );
    await gnuOld.run();
    expect(
      await readFile(join(gnuOld.outDir, "plain.txt"), "utf8"),
      "GNU oldgnu header atime bytes at offset 345 are not read as ustar prefix"
    ).toBe("gnu-ok");
  });
});
