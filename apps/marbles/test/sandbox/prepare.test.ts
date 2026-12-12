import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContainers } from "@foundry/sandbox/node";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { describe, expect, it, vi } from "vitest";
import { guestAuth } from "~/host/guest/credentials";
import { guestArtifact, prepareGuest } from "~/host/guest/prepare";
import {
  CLI_HARNESSES,
  type GuestDescriptor,
  TRANSPORT_TRUST_ENVIRONMENT,
} from "~/lib/managers/cli-harnesses";

describe("guest CLI preparation", () => {
  it("pins the SDK paired native binaries for both Linux architectures", () => {
    expect(guestArtifact("pi", "aarch64")).toMatchObject({
      archive: {
        sha256:
          "7fd2ea14fca390ebf9f47438baaef07c4b3d13db7cc8e459831118391b7ea65b",
        url: "https://github.com/earendil-works/pi/releases/download/v1.3.0/pi-linux-arm64.tar.gz",
      },
      executable: "/opt/foundry/pi/pi",
      version: "1.3.0",
    });
    expect(guestArtifact("pi", "x86_64").archive).toMatchObject({
      sha256:
        "24f5be328b66d4da36876296989501974f43ab8434fbb57c35c523a3ea505ded",
    });
    expect(guestArtifact("claude-code", "aarch64\n")).toMatchObject({
      executable: "/opt/foundry/bin/claude",
      files: [
        {
          executable: true,
          member: "package/claude",
          path: "/opt/foundry/bin/claude",
        },
      ],
      packageName: "@anthropic-ai/claude-agent-sdk-linux-arm64",
      version: "0.3.330",
    });
    const codex = guestArtifact("codex", "x86_64");
    expect(codex).toMatchObject({
      executable: "/opt/foundry/bin/codex",
      packageName: "@openai/codex",
      version: "0.166.0-linux-x64",
    });
    expect(codex.files).toContainEqual({
      executable: true,
      member: "package/vendor/x86_64-unknown-linux-musl/bin/codex",
      path: "/opt/foundry/bin/codex",
    });
    expect(codex.files).toContainEqual({
      executable: false,
      member: "package/vendor/x86_64-unknown-linux-musl/codex-package.json",
      path: "/opt/foundry/codex-package.json",
    });
    expect(
      codex.files.some((file) => file.member.includes("zsh")),
      "0.166.0 omits removed zsh member"
    ).toBe(false);
    expect(guestArtifact("codex", "aarch64").files[0]?.member).toBe(
      "package/vendor/aarch64-unknown-linux-musl/bin/codex"
    );
    expect(() => guestArtifact("codex", "unknown")).toThrow(
      "Unsupported guest architecture"
    );
    expect(() => guestArtifact("codex", "constructor")).toThrow(
      "Unsupported guest architecture"
    );
  });

  it("installs before use, isolates writable state, and keeps keys out of persisted configuration", async () => {
    let installed = false;
    const runtime = createFakeDriver({
      exec: (command) => {
        if (command[0] === "uname") {
          return { exitCode: 0, stderr: "", stdout: "aarch64\n" };
        }
        if (command[0] === "chmod") {
          installed = true;
        }
        if (command[1] === "--version") {
          return {
            exitCode: installed ? 0 : 127,
            stderr: "",
            stdout: installed ? "2.1.330" : "",
          };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });
    const containers = createContainers({
      driver: runtime,
      instanceLabel: "prepare-test",
      store: new MemoryContainerStore(),
    });
    const container = await containers.start({
      image: "fixture",
    });
    try {
      const download = vi.fn(async () => ({
        "/opt/foundry/bin/claude": new Uint8Array([1, 2, 3]),
      }));
      const first = await prepareGuest(container, {
        auth: { apiKey: "key-first", kind: "apiKey" },
        download,
        harness: "claude-code",
        sessionId: "first",
        signal: new AbortController().signal,
      });
      const second = await prepareGuest(container, {
        auth: await guestAuth("claude-code", {
          apiKey: "key-second",
          env: {
            ANTHROPIC_API_KEY: "instance-key",
            ANTHROPIC_BASE_URL: "https://selected.example/v1",
          },
        }),
        download,
        harness: "claude-code",
        sessionId: "second",
        signal: new AbortController().signal,
      });
      expect(download).toHaveBeenCalledTimes(1);
      const codex = await prepareGuest(container, {
        auth: { apiKey: "codex-key", kind: "apiKey" },
        harness: "codex",
        preinstalledExecutable: "/opt/foundry/bin/codex",
        sessionId: "codex",
        signal: new AbortController().signal,
      });
      expect(codex.environment.PATH).toContain("/opt/foundry/codex-path");
      expect(first.environment.PATH).toBe(second.environment.PATH);
      expect(first.environment.PATH).not.toContain("/opt/foundry/codex-path");
      expect(first.environment.CLAUDE_CONFIG_DIR).not.toBe(
        second.environment.CLAUDE_CONFIG_DIR
      );
      expect(first.environment.ANTHROPIC_API_KEY).toBe("key-first");
      expect(second.environment.ANTHROPIC_API_KEY).toBe("key-second");
      expect(second.environment.ANTHROPIC_BASE_URL).toBe(
        "https://selected.example/v1"
      );
      expect(JSON.stringify(container.row)).not.toContain("key-first");
      expect(
        JSON.stringify([...(runtime.handles[0]?.files ?? [])])
      ).not.toContain("key-first");
      expect(first.environment.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();

      let agyInstalled = false;
      const installedBins = new Set<string>();
      const agyRuntime = createFakeDriver({
        exec: (command) => {
          if (command[0] === "uname") {
            return { exitCode: 0, stderr: "", stdout: "x86_64\n" };
          }
          if (command[0] === "chmod" && command[2] !== undefined) {
            agyInstalled = true;
            installedBins.add(command[2]);
          }
          if (command[1] === "--version") {
            const present =
              command[0] !== undefined && installedBins.has(command[0]);
            return {
              exitCode: present && agyInstalled ? 0 : 127,
              stderr: "",
              stdout: present && agyInstalled ? "agy 1.2.3" : "",
            };
          }
          return { exitCode: 0, stderr: "", stdout: "" };
        },
      });
      const agyContainers = createContainers({
        driver: agyRuntime,
        instanceLabel: "prepare-open-descriptor",
        store: new MemoryContainerStore(),
      });
      const agyContainer = await agyContainers.start({ image: "fixture" });
      try {
        const agyDescriptor: GuestDescriptor<{ readonly token: string }> = {
          artifact: (arch) => ({
            executable: "/opt/foundry/bin/agy",
            files: [
              {
                executable: true,
                member: `agy-${arch}/agy`,
                path: "/opt/foundry/bin/agy",
              },
            ],
            packageName: "@example/agy",
            version: "1.2.3",
          }),
          env: (state, auth) => ({
            AGY_HOME: `${state}/agy`,
            AGY_TOKEN: auth.token,
          }),
          expectedVersion: "1.2.3",
          pathEntries: ["/opt/foundry/agy-bin"],
          reservedEnvironment: ["AGY_TOKEN"],
          stateDir: "agy",
        };
        expect(guestArtifact(agyDescriptor, "x86_64")).toMatchObject({
          executable: "/opt/foundry/bin/agy",
          version: "1.2.3",
        });
        const agyDownload = vi.fn(async () => ({
          "/opt/foundry/bin/agy": new Uint8Array([9, 8, 7]),
        }));
        const agyFirst = await prepareGuest(agyContainer, {
          auth: { token: "agy-secret-1" },
          download: agyDownload,
          guest: agyDescriptor,
          harness: "agy",
          sessionId: "agy-sess-1",
          signal: new AbortController().signal,
        });
        const agySecond = await prepareGuest(agyContainer, {
          auth: { token: "agy-secret-2" },
          download: agyDownload,
          guest: agyDescriptor,
          harness: "agy",
          sessionId: "agy-sess-2",
          signal: new AbortController().signal,
        });
        expect(
          agyDownload,
          "custom descriptor downloads once"
        ).toHaveBeenCalledTimes(1);
        expect(agyFirst.executable).toBe("/opt/foundry/bin/agy");
        expect(agyFirst.environment.AGY_TOKEN).toBe("agy-secret-1");
        expect(agySecond.environment.AGY_TOKEN).toBe("agy-secret-2");
        expect(agyFirst.environment.PATH).toContain("/opt/foundry/agy-bin");
        expect(agyFirst.environment.AGY_HOME).not.toBe(
          agySecond.environment.AGY_HOME
        );

        const altAgyDescriptor: GuestDescriptor<{ readonly token: string }> = {
          ...agyDescriptor,
          artifact: (arch) => ({
            executable: "/opt/foundry/bin/agy-alt",
            files: [
              {
                executable: true,
                member: `agy-alt-${arch}/agy`,
                path: "/opt/foundry/bin/agy-alt",
              },
            ],
            packageName: "@example/agy-alt",
            version: "1.2.3",
          }),
          env: (state, auth) => ({
            AGY_ALT_HOME: `${state}/agy-alt`,
            AGY_TOKEN: auth.token,
          }),
          stateDir: "agy-alt",
        };
        const altAgyDownload = vi.fn(async () => ({
          "/opt/foundry/bin/agy-alt": new Uint8Array([4, 5, 6]),
        }));
        const agyAlt = await prepareGuest(agyContainer, {
          auth: { token: "agy-alt-secret" },
          download: altAgyDownload,
          guest: altAgyDescriptor,
          harness: "agy",
          sessionId: "agy-alt-sess",
          signal: new AbortController().signal,
        });
        expect(
          altAgyDownload,
          "distinct descriptor with same harness name and version does not reuse cached executable"
        ).toHaveBeenCalledTimes(1);
        expect(agyAlt.executable).toBe("/opt/foundry/bin/agy-alt");
        expect(agyAlt.environment.AGY_ALT_HOME).toContain("/agy-alt");

        await expect(
          prepareGuest(agyContainer, {
            auth: { token: "x" },
            guest: { ...agyDescriptor, stateDir: "../escape" },
            harness: "agy",
            sessionId: "bad-state",
            signal: new AbortController().signal,
          }),
          "rejects escaping guest stateDir"
        ).rejects.toThrow("Invalid guest state directory");
        const checkBuiltinAuthTyping = () =>
          // @ts-expect-error Codex does not accept Claude OAuth credentials.
          prepareGuest(agyContainer, {
            auth: { kind: "oauth", token: "wrong-kind" },
            harness: "codex",
            sessionId: "bad-type",
            signal: new AbortController().signal,
          });
        const checkBuiltinOverrideAuthTyping = () =>
          prepareGuest(agyContainer, {
            auth: { kind: "oauth", token: "wrong-kind" },
            guest: agyDescriptor as unknown as GuestDescriptor<{
              readonly kind: "oauth";
              readonly token: string;
            }>,
            // @ts-expect-error Built-in CliHarness cannot fall through to PrepareCustomGuestOptions with mismatched auth.
            harness: "codex",
            sessionId: "bad-override-type",
            signal: new AbortController().signal,
          });
        expect(typeof checkBuiltinAuthTyping).toBe("function");
        expect(typeof checkBuiltinOverrideAuthTyping).toBe("function");

        await expect(
          prepareGuest(agyContainer, {
            auth: { token: "x" },
            harness: "unknown-acp",
            sessionId: "missing-desc",
            signal: new AbortController().signal,
          } as never),
          "rejects unknown harness without guest descriptor"
        ).rejects.toThrow("requires a guest descriptor");
      } finally {
        await agyContainers.shutdown();
      }
    } finally {
      await containers.shutdown();
    }
  });

  it("supports pre-baked descriptors without artifact, runs prepare hooks on cache hits, and verifies sha512 and sha256 archive checksums", async () => {
    const execCalls: string[][] = [];
    let binaryPresent = true;
    let versionOutput = "hermes 2.4.0";
    let sharedVersion = "2.0.0";
    const regularFiles = new Set([
      "/usr/local/bin/hermes",
      "/usr/local/bin/hermes-link",
      "/opt/foundry/bin/shared",
    ]);
    const executablePaths = new Set([
      "/usr/local/bin/hermes",
      "/usr/local/bin/hermes-link",
      "/usr/local/bin/dir-only",
      "/opt/foundry/bin/shared",
    ]);
    const runtime = createFakeDriver({
      exec: (command) => {
        execCalls.push([...command]);
        if (command[0] === "test" && command[1] === "-f") {
          const target = command[2] ?? "";
          const present =
            target === "/usr/local/bin/hermes"
              ? binaryPresent
              : regularFiles.has(target);
          return { exitCode: present ? 0 : 1, stderr: "", stdout: "" };
        }
        if (command[0] === "test" && command[1] === "-x") {
          const target = command[2] ?? "";
          const present =
            target === "/usr/local/bin/hermes"
              ? binaryPresent
              : executablePaths.has(target);
          return { exitCode: present ? 0 : 1, stderr: "", stdout: "" };
        }
        if (
          command[0] === "/usr/local/bin/hermes" &&
          command[1] === "--version"
        ) {
          return { exitCode: 0, stderr: "", stdout: versionOutput };
        }
        if (
          command[0] === "/opt/foundry/bin/shared" &&
          command[1] === "--version"
        ) {
          return { exitCode: 0, stderr: "", stdout: `shared ${sharedVersion}` };
        }
        if (command[0] === "sh" && command[3] === "check-cli") {
          return { exitCode: 1, stderr: "", stdout: "" };
        }
        if (command[0] === "uname") {
          return { exitCode: 0, stderr: "", stdout: "x86_64\n" };
        }
        if (command[1] === "--version") {
          return { exitCode: 0, stderr: "", stdout: "archive-cli 1.0.0" };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });
    const containers = createContainers({
      driver: runtime,
      instanceLabel: "prebaked-and-sha512",
      store: new MemoryContainerStore(),
    });
    const container = await containers.start({ image: "fixture" });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const archiveDir = mkdtempSync(join(tmpdir(), "marbles-archive-test-"));
    try {
      const prepareCalls: {
        readonly executable: string;
        readonly sessionId: string;
        readonly state: string;
        readonly token: string;
      }[] = [];
      const prebakedDescriptor: GuestDescriptor<{ readonly token: string }> = {
        env: (state, auth) => ({
          HERMES_HOME: `${state}/hermes`,
          HERMES_TOKEN: auth.token,
        }),
        expectedVersion: "2.4.0",
        prebakedExecutable: "/usr/local/bin/hermes",
        prepare: async ({ auth, executable, sessionId, state }) => {
          prepareCalls.push({
            executable,
            sessionId,
            state,
            token: auth.token,
          });
        },
        provisioning: "prebaked",
        reservedEnvironment: [...TRANSPORT_TRUST_ENVIRONMENT, "HERMES_TOKEN"],
        stateDir: "hermes",
      };

      expect(TRANSPORT_TRUST_ENVIRONMENT).toContain("HTTPS_PROXY");
      expect(() => guestArtifact(prebakedDescriptor, "x86_64")).toThrow(
        "does not define an artifact"
      );

      const first = await prepareGuest(container, {
        auth: { token: "tok-1" },
        guest: prebakedDescriptor,
        harness: "hermes",
        sessionId: "s-1",
        signal: new AbortController().signal,
      });
      const second = await prepareGuest(container, {
        auth: { token: "tok-2" },
        guest: prebakedDescriptor,
        harness: "hermes",
        sessionId: "s-2",
        signal: new AbortController().signal,
      });

      expect(first.executable).toBe("/usr/local/bin/hermes");
      expect(second.executable).toBe("/usr/local/bin/hermes");
      expect(first.environment.HERMES_TOKEN).toBe("tok-1");
      expect(second.environment.HERMES_TOKEN).toBe("tok-2");
      expect(
        execCalls.filter((argv) => argv[0] === "test"),
        "verifies prebaked executable regular file directly without sh -c and caches verification"
      ).toEqual([
        ["test", "-f", "/usr/local/bin/hermes"],
        ["test", "-x", "/usr/local/bin/hermes"],
      ]);
      expect(
        execCalls.some((argv) => argv[0] === "uname"),
        "prebaked descriptor with prebakedExecutable skips uname"
      ).toBe(false);
      expect(
        prepareCalls,
        "prepare hook runs on every session including cache hits"
      ).toHaveLength(2);
      expect(prepareCalls[0]?.sessionId).toBe("s-1");
      expect(prepareCalls[1]?.sessionId).toBe("s-2");

      binaryPresent = false;
      await expect(
        prepareGuest(container, {
          auth: { token: "tok-3" },
          guest: { ...prebakedDescriptor },
          harness: "hermes",
          sessionId: "s-3",
          signal: new AbortController().signal,
        }),
        "fails closed when prebaked binary is missing"
      ).rejects.toThrow("missing or not executable");

      binaryPresent = true;
      versionOutput = "hermes v2.4.0";
      const vPrefixed = await prepareGuest(container, {
        auth: { token: "tok-v" },
        guest: { ...prebakedDescriptor },
        harness: "hermes",
        sessionId: "s-v",
        signal: new AbortController().signal,
      });
      expect(vPrefixed.executable, "accepts v-prefixed exact version").toBe(
        "/usr/local/bin/hermes"
      );

      for (const badVersion of [
        "hermes 1.0.0",
        "hermes 12.4.0",
        "hermes 2.4.01",
        "hermes 2.4.0-rc1",
      ]) {
        versionOutput = badVersion;
        await expect(
          prepareGuest(container, {
            auth: { token: "tok-4" },
            guest: { ...prebakedDescriptor },
            harness: "hermes",
            sessionId: `s-bad-${badVersion}`,
            signal: new AbortController().signal,
          }),
          `rejects non-exact version "${badVersion}"`
        ).rejects.toThrow("does not match expected version 2.4.0");
      }

      await expect(
        prepareGuest(container, {
          auth: { token: "tok-5" },
          guest: {
            ...prebakedDescriptor,
            prebakedExecutable: "relative/hermes",
          },
          harness: "hermes",
          sessionId: "s-5",
          signal: new AbortController().signal,
        }),
        "rejects non-absolute prebakedExecutable"
      ).rejects.toThrow("Invalid guest executable path");

      await expect(
        prepareGuest(container, {
          auth: { token: "tok-6" },
          guest: prebakedDescriptor,
          harness: "hermes",
          provisioning: "upload",
          sessionId: "s-6",
          signal: new AbortController().signal,
        }),
        "upload provisioning without artifact fails closed"
      ).rejects.toThrow("requires an artifact builder");

      const dirOnlyDescriptor: GuestDescriptor<{ readonly token: string }> = {
        env: (state, auth) => ({
          HERMES_HOME: `${state}/dir-only`,
          HERMES_TOKEN: auth.token,
        }),
        prebakedExecutable: "/usr/local/bin/dir-only",
        provisioning: "prebaked",
        reservedEnvironment: ["HERMES_TOKEN"],
        stateDir: "dir-only",
      };
      await expect(
        prepareGuest(container, {
          auth: { token: "tok-dir" },
          guest: dirOnlyDescriptor,
          harness: "hermes-dir",
          sessionId: "s-dir-1",
          signal: new AbortController().signal,
        }),
        "rejects directory path even when expectedVersion is omitted"
      ).rejects.toThrow("regular file required");

      const symlinkDescriptor: GuestDescriptor<{ readonly token: string }> = {
        env: (state, auth) => ({
          HERMES_HOME: `${state}/link`,
          HERMES_TOKEN: auth.token,
        }),
        prebakedExecutable: "/usr/local/bin/hermes-link",
        provisioning: "prebaked",
        reservedEnvironment: ["HERMES_TOKEN"],
        stateDir: "link",
      };
      const symlinkPrepared = await prepareGuest(container, {
        auth: { token: "tok-link" },
        guest: symlinkDescriptor,
        harness: "hermes-link",
        sessionId: "s-link-1",
        signal: new AbortController().signal,
      });
      expect(
        symlinkPrepared.executable,
        "accepts symlink pointing to an executable regular file"
      ).toBe("/usr/local/bin/hermes-link");

      await expect(
        prepareGuest(container, {
          auth: { apiKey: "k", kind: "apiKey" },
          guest: prebakedDescriptor,
          harness: "codex",
          sessionId: "s-foreign-builtin",
          signal: new AbortController().signal,
        } as never),
        "rejects pairing a built-in harness with a foreign guest descriptor"
      ).rejects.toThrow("cannot be paired with a foreign guest descriptor");

      const sharedPrebaked: GuestDescriptor<{ readonly token: string }> = {
        env: (state, auth) => ({
          SHARED_HOME: `${state}/shared`,
          SHARED_TOKEN: auth.token,
        }),
        expectedVersion: "2.0.0",
        prebakedExecutable: "/opt/foundry/bin/shared",
        provisioning: "prebaked",
        reservedEnvironment: ["SHARED_TOKEN"],
        stateDir: "shared",
      };
      const sharedFirst = await prepareGuest(container, {
        auth: { token: "t1" },
        guest: sharedPrebaked,
        harness: "shared-a",
        sessionId: "shared-1",
        signal: new AbortController().signal,
      });
      expect(sharedFirst.executable).toBe("/opt/foundry/bin/shared");

      const sharedOverwriter: GuestDescriptor<{ readonly token: string }> = {
        artifact: () => ({
          executable: "/opt/foundry/bin/shared",
          files: [
            {
              executable: true,
              member: "shared",
              path: "/opt/foundry/bin/shared",
            },
          ],
          packageName: "@example/shared-b",
          version: "9.9.9",
        }),
        env: (state, auth) => ({
          SHARED_B_HOME: `${state}/shared-b`,
          SHARED_B_TOKEN: auth.token,
        }),
        expectedVersion: "9.9.9",
        reservedEnvironment: ["SHARED_B_TOKEN"],
        stateDir: "shared-b",
      };
      await prepareGuest(container, {
        auth: { token: "t2" },
        download: async () => {
          sharedVersion = "9.9.9";
          return { "/opt/foundry/bin/shared": new Uint8Array([9, 9, 9]) };
        },
        guest: sharedOverwriter,
        harness: "shared-b",
        sessionId: "shared-2",
        signal: new AbortController().signal,
      });
      await expect(
        prepareGuest(container, {
          auth: { token: "t3" },
          guest: sharedPrebaked,
          harness: "shared-a",
          sessionId: "shared-3",
          signal: new AbortController().signal,
        }),
        "cache invalidates after another descriptor overwrites the same executable path"
      ).rejects.toThrow("does not match expected version 2.0.0");

      sharedVersion = "2.0.0";
      let copyInInterceptor:
        | ((
            files: Readonly<Record<string, Uint8Array | string>>
          ) => Promise<void>)
        | undefined;
      const partialContainer = {
        ...container,
        files: {
          ...container.files,
          copyIn: async (
            files: Readonly<Record<string, Uint8Array | string>>
          ) => {
            if (copyInInterceptor !== undefined) {
              const hook = copyInInterceptor;
              copyInInterceptor = undefined;
              await hook(files);
              return;
            }
            await container.files.copyIn(files);
          },
        },
      };
      const partialFirst = await prepareGuest(partialContainer, {
        auth: { token: "p1" },
        guest: sharedPrebaked,
        harness: "shared-a",
        sessionId: "shared-partial-1",
        signal: new AbortController().signal,
      });
      expect(partialFirst.executable).toBe("/opt/foundry/bin/shared");

      copyInInterceptor = async (files) => {
        await container.files.copyIn({
          "/opt/foundry/bin/shared":
            files["/opt/foundry/bin/shared"] ?? new Uint8Array(),
        });
        sharedVersion = "8.8.8";
        throw new Error("companion file copy failed mid-batch");
      };
      const partialOverwriter: GuestDescriptor<{ readonly token: string }> = {
        artifact: () => ({
          executable: "/opt/foundry/bin/shared",
          files: [
            {
              executable: true,
              member: "shared",
              path: "/opt/foundry/bin/shared",
            },
            {
              executable: false,
              member: "companion.dat",
              path: "/opt/foundry/bin/companion.dat",
            },
          ],
          packageName: "@example/shared-partial",
          version: "8.8.8",
        }),
        env: (state, auth) => ({
          SHARED_P_HOME: `${state}/shared-p`,
          SHARED_P_TOKEN: auth.token,
        }),
        expectedVersion: "8.8.8",
        reservedEnvironment: ["SHARED_P_TOKEN"],
        stateDir: "shared-p",
      };
      await expect(
        prepareGuest(partialContainer, {
          auth: { token: "p2" },
          download: async () => ({
            "/opt/foundry/bin/companion.dat": new Uint8Array([1]),
            "/opt/foundry/bin/shared": new Uint8Array([8, 8, 8]),
          }),
          guest: partialOverwriter,
          harness: "shared-partial",
          sessionId: "shared-partial-2",
          signal: new AbortController().signal,
        }),
        "mid-batch copyIn failure propagates original transfer error"
      ).rejects.toThrow("companion file copy failed mid-batch");
      await expect(
        prepareGuest(partialContainer, {
          auth: { token: "p3" },
          guest: sharedPrebaked,
          harness: "shared-a",
          sessionId: "shared-partial-3",
          signal: new AbortController().signal,
        }),
        "mid-batch copyIn failure still invalidates cached executable generation"
      ).rejects.toThrow("does not match expected version 2.0.0");

      writeFileSync(join(archiveDir, "cli"), "#!/bin/sh\necho 1.0.0\n");
      const tarballPath = join(archiveDir, "cli.tar.gz");
      execFileSync("tar", ["-czf", tarballPath, "-C", archiveDir, "cli"]);
      const tarballBytes = new Uint8Array(readFileSync(tarballPath));
      const sha512Hex = createHash("sha512").update(tarballBytes).digest("hex");
      const sha512Sri = `sha512-${createHash("sha512").update(tarballBytes).digest("base64")}`;
      const sha256Hex = createHash("sha256").update(tarballBytes).digest("hex");

      const releaseBase = "https://releases.example.com/cli/v1.0.0/";
      const makeArchiveDescriptor = (
        archive:
          | { readonly sha256: string; readonly url: string }
          | { readonly sha512: string; readonly url: string }
      ): GuestDescriptor<{ readonly key: string }> => ({
        artifact: () => ({
          archive,
          executable: "/opt/foundry/bin/archive-cli",
          files: [
            {
              executable: true,
              member: "cli",
              path: "/opt/foundry/bin/archive-cli",
            },
          ],
          packageName: "@example/archive-cli",
          version: "1.0.0",
        }),
        env: (state, auth) => ({
          ARCHIVE_CLI_KEY: auth.key,
          ARCHIVE_HOME: `${state}/archive`,
        }),
        expectedVersion: "1.0.0",
        releaseBaseURL: releaseBase,
        reservedEnvironment: ["ARCHIVE_CLI_KEY"],
        stateDir: "archive",
      });

      const archiveRuntime = createFakeDriver({
        exec: (command) => {
          if (command[0] === "uname") {
            return { exitCode: 0, stderr: "", stdout: "x86_64\n" };
          }
          if (command[0] === "sh" && command[3] === "check-cli") {
            return { exitCode: 1, stderr: "", stdout: "" };
          }
          if (command[1] === "--version") {
            return { exitCode: 0, stderr: "", stdout: "1.0.0" };
          }
          return { exitCode: 0, stderr: "", stdout: "" };
        },
      });
      const archiveContainers = createContainers({
        driver: archiveRuntime,
        instanceLabel: "archive-checksum",
        store: new MemoryContainerStore(),
      });
      const archiveContainer = await archiveContainers.start({
        image: "fixture",
      });
      try {
        fetchSpy.mockImplementation(
          async () => new Response(tarballBytes, { status: 200 })
        );

        const sha512HexRes = await prepareGuest(archiveContainer, {
          auth: { key: "k1" },
          guest: makeArchiveDescriptor({
            sha512: sha512Hex.toUpperCase(),
            url: `${releaseBase}cli-x64.tar.gz`,
          }),
          harness: "archive-sha512-hex",
          sessionId: "a-1",
          signal: new AbortController().signal,
        });
        expect(sha512HexRes.executable).toBe("/opt/foundry/bin/archive-cli");

        const sha512SriRes = await prepareGuest(archiveContainer, {
          auth: { key: "k2" },
          guest: makeArchiveDescriptor({
            sha512: sha512Sri,
            url: `${releaseBase}cli-x64.tar.gz`,
          }),
          harness: "archive-sha512-sri",
          sessionId: "a-2",
          signal: new AbortController().signal,
        });
        expect(sha512SriRes.executable).toBe("/opt/foundry/bin/archive-cli");

        const sha256Res = await prepareGuest(archiveContainer, {
          auth: { key: "k3" },
          guest: makeArchiveDescriptor({
            sha256: sha256Hex.toUpperCase(),
            url: `${releaseBase}cli-x64.tar.gz`,
          }),
          harness: "archive-sha256",
          sessionId: "a-3",
          signal: new AbortController().signal,
        });
        expect(sha256Res.executable).toBe("/opt/foundry/bin/archive-cli");

        await expect(
          prepareGuest(archiveContainer, {
            auth: { key: "k4" },
            guest: makeArchiveDescriptor({
              sha512: "0".repeat(128),
              url: `${releaseBase}cli-x64.tar.gz`,
            }),
            harness: "archive-sha512-mismatch",
            sessionId: "a-4",
            signal: new AbortController().signal,
          }),
          "fails closed on sha512 digest mismatch"
        ).rejects.toThrow("integrity check failed");

        await expect(
          prepareGuest(archiveContainer, {
            auth: { key: "k5" },
            guest: makeArchiveDescriptor({
              sha512: "not-a-valid-digest",
              url: `${releaseBase}cli-x64.tar.gz`,
            }),
            harness: "archive-sha512-malformed",
            sessionId: "a-5",
            signal: new AbortController().signal,
          }),
          "fails closed on malformed sha512 checksum"
        ).rejects.toThrow("sha512 checksum is invalid");

        await expect(
          prepareGuest(archiveContainer, {
            auth: { key: "k6" },
            guest: {
              ...makeArchiveDescriptor({
                sha512: sha512Hex,
                url: "https://releases.example.com/cli-evil/cli-x64.tar.gz",
              }),
              releaseBaseURL: "https://releases.example.com/cli",
            },
            harness: "archive-url-boundary",
            sessionId: "a-6",
            signal: new AbortController().signal,
          }),
          "rejects sibling-prefix URL bypass against releaseBaseURL without trailing slash"
        ).rejects.toThrow("pinned official release");
      } finally {
        await archiveContainers.shutdown();
      }
    } finally {
      fetchSpy.mockRestore();
      rmSync(archiveDir, { force: true, recursive: true });
      await containers.shutdown();
    }
  });
});

describe("guest environments", () => {
  it("sends each harness only its own credential", () => {
    expect(
      CLI_HARNESSES.pi.env("/state", { apiKey: "pi-key", kind: "apiKey" })
    ).toEqual({
      FOUNDRY_PI_API_KEY: "pi-key",
      PI_CODING_AGENT_DIR: "/state/pi",
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
    });
    expect(
      CLI_HARNESSES["claude-code"].env("/state", {
        kind: "oauth",
        token: "subscription",
      })
    ).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "subscription",
      CLAUDE_CONFIG_DIR: "/state/claude",
    });
    expect(
      CLI_HARNESSES.codex.env("/state", { apiKey: "key", kind: "apiKey" })
    ).toEqual({ CODEX_HOME: "/state/codex", OPENAI_API_KEY: "key" });
    expect(
      CLI_HARNESSES.codex.env("/state", {
        kind: "chatgpt",
        tokens: { accessToken: "token", chatgptAccountId: "account" },
      })
    ).toEqual({ CODEX_HOME: "/state/codex" });
  });
});

describe("guest authentication", () => {
  it("prefers the session's key and refuses a blank credential", async () => {
    for (const [harness, variable] of [
      ["claude-code", "ANTHROPIC_BASE_URL"],
      ["codex", "OPENAI_BASE_URL"],
    ] as const) {
      await expect(
        guestAuth(harness, { env: { [variable]: "relative-endpoint" } })
      ).rejects.toThrow(`Invalid ${variable} for sandbox sessions`);
    }
    await expect(
      guestAuth("codex", { apiKey: "key", oauthToken: "ignored" })
    ).resolves.toEqual({ apiKey: "key", kind: "apiKey" });
    await expect(guestAuth("claude-code", { apiKey: "  " })).rejects.toThrow(
      "claude-code requires explicit per-session authentication"
    );
    await expect(
      guestAuth("claude-code", { oauthToken: "explicit" })
    ).resolves.toEqual({ kind: "oauth", token: "explicit" });
    await expect(guestAuth("claude-code", { oauthToken: " " })).rejects.toThrow(
      "explicit per-session authentication"
    );
    await expect(guestAuth("codex", { apiKey: "\t " })).rejects.toThrow(
      "codex requires explicit per-session authentication"
    );
  });

  it("authenticates through descriptor options and falls through for an empty key", async () => {
    const tokens = { accessToken: "access", chatgptAccountId: "account" };
    const authenticators = {
      "claude-code": vi.fn(async ({ oauthToken }: { oauthToken?: string }) => ({
        kind: "oauth" as const,
        token: oauthToken ?? "keychain",
      })),
      codex: vi.fn(async () => ({ kind: "chatgpt" as const, tokens })),
      pi: vi.fn(async () => ({ apiKey: "pi-key", kind: "apiKey" as const })),
    };
    await expect(
      guestAuth("codex", { apiKey: "" }, authenticators)
    ).resolves.toEqual({
      kind: "chatgpt",
      tokens,
    });
    await expect(
      guestAuth(
        "claude-code",
        { apiKey: "", oauthToken: "explicit" },
        authenticators
      )
    ).resolves.toEqual({ kind: "oauth", token: "explicit" });
    await expect(guestAuth("claude-code", {}, authenticators)).resolves.toEqual(
      {
        kind: "oauth",
        token: "keychain",
      }
    );
    await expect(
      guestAuth("codex", { apiKey: "key" }, authenticators)
    ).resolves.toEqual({
      apiKey: "key",
      kind: "apiKey",
    });
    await expect(
      guestAuth(
        "codex",
        {
          apiKey: "key",
          env: { OPENAI_BASE_URL: "https://custom.example/v1" },
        },
        authenticators
      )
    ).rejects.toThrow("unsupported in a sandbox");
    expect(authenticators.codex).toHaveBeenCalledOnce();
  });
});
