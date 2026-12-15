import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { gzipSync } from "node:zlib";
import { createContainers, type SandboxPipedProcess } from "@foundry/sandbox";
import { transferDirectoryOut } from "@foundry/sandbox/node";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { describe, expect, it, onTestFinished } from "vitest";

const enc = new TextEncoder();

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

function buildTarBlock(
  name: string,
  typeFlag: string,
  size: number,
  mode: number
): Uint8Array {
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
}

function padTar(data: Uint8Array): Uint8Array {
  const rem = data.byteLength % 512;
  if (rem === 0) {
    return data;
  }
  const padded = new Uint8Array(data.byteLength + (512 - rem));
  padded.set(data);
  return padded;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

describe("transfer archive guards", () => {
  it("blocks tar bombs, malformed PAX, absolute root paths, read-only dirs, guest exclude bypass, and SIGTERM-ignoring guests", async () => {
    const root = await makeTempDir("sandbox-tar-hardening-");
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
      { exclude: ["{leaked,other}.tmp"] }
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
