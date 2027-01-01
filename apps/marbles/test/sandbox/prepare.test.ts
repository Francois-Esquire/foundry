import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SANDBOX_HARNESSES, sandboxAuth } from "~/host/sandbox/credentials";
import { prepareSandbox, sandboxArtifact } from "~/host/sandbox/prepare";
import {
  CLI_HARNESSES,
  type SandboxDescriptor,
  TRANSPORT_TRUST_ENVIRONMENT,
} from "~/lib/managers/cli-harnesses";
import {
  createTempDirs,
  withFakeContainer,
} from "../helpers/provider-fixtures";

const { signal } = new AbortController();

interface TokenAuth {
  readonly token: string;
}
type TokenDescriptorOverrides = Partial<
  Omit<SandboxDescriptor<TokenAuth>, "artifact" | "env" | "stateDir">
> & {
  readonly artifact?: SandboxDescriptor<TokenAuth>["artifact"];
  readonly prebakedExecutable?: string;
  readonly provisioning?: SandboxDescriptor<TokenAuth>["provisioning"];
};

function tokenDescriptor(
  name: string,
  overrides: TokenDescriptorOverrides
): SandboxDescriptor<TokenAuth> {
  const upper = name.toUpperCase().replaceAll("-", "_");
  return {
    env: (state: string, auth: TokenAuth) => ({
      [`${upper}_HOME`]: `${state}/${name}`,
      [`${upper}_TOKEN`]: auth.token,
    }),
    reservedEnvironment: [`${upper}_TOKEN`],
    stateDir: name,
    ...overrides,
  } as SandboxDescriptor<TokenAuth>;
}

describe("sandbox CLI preparation", () => {
  it("pins the SDK paired native binaries for both Linux architectures", () => {
    expect(sandboxArtifact("pi", "aarch64")).toMatchObject({
      archive: {
        sha256:
          "7fd2ea14fca390ebf9f47438baaef07c4b3d13db7cc8e459831118391b7ea65b",
        url: "https://github.com/earendil-works/pi/releases/download/v1.3.0/pi-linux-arm64.tar.gz",
      },
      executable: "/opt/foundry/pi/pi",
      version: "1.3.0",
    });
    expect(sandboxArtifact("pi", "x86_64").archive).toMatchObject({
      sha256:
        "24f5be328b66d4da36876296989501974f43ab8434fbb57c35c523a3ea505ded",
    });
    expect(sandboxArtifact("claude-code", "aarch64\n")).toMatchObject({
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
    const codex = sandboxArtifact("codex", "x86_64");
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
    expect(sandboxArtifact("codex", "aarch64").files[0]?.member).toBe(
      "package/vendor/aarch64-unknown-linux-musl/bin/codex"
    );
    expect(() => sandboxArtifact("codex", "unknown")).toThrow(
      "Unsupported sandbox architecture"
    );
    expect(() => sandboxArtifact("codex", "constructor")).toThrow(
      "Unsupported sandbox architecture"
    );
  });

  it("installs before use, isolates writable state, and keeps keys out of persisted configuration", async () => {
    let installed = false;
    await withFakeContainer(
      {
        driver: {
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
        },
        label: "prepare-test",
      },
      async (container, runtime) => {
        const download = vi.fn(async () => ({
          "/opt/foundry/bin/claude": new Uint8Array([1, 2, 3]),
        }));
        const first = await prepareSandbox(container, {
          auth: { apiKey: "key-first", kind: "apiKey" },
          download,
          harness: "claude-code",
          sessionId: "first",
          signal,
        });
        const second = await prepareSandbox(container, {
          auth: await sandboxAuth("claude-code", {
            apiKey: "key-second",
            env: {
              ANTHROPIC_API_KEY: "instance-key",
              ANTHROPIC_BASE_URL: "https://selected.example/v1",
            },
          }),
          download,
          harness: "claude-code",
          sessionId: "second",
          signal,
        });
        expect(download).toHaveBeenCalledTimes(1);
        const codex = await prepareSandbox(container, {
          auth: { apiKey: "codex-key", kind: "apiKey" },
          harness: "codex",
          preinstalledExecutable: "/opt/foundry/bin/codex",
          sessionId: "codex",
          signal,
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
      }
    );

    const installedBins = new Set<string>();
    await withFakeContainer(
      {
        driver: {
          exec: (command) => {
            if (command[0] === "uname") {
              return { exitCode: 0, stderr: "", stdout: "x86_64\n" };
            }
            if (command[0] === "chmod" && command[2] !== undefined) {
              installedBins.add(command[2]);
            }
            if (command[1] === "--version") {
              const present =
                command[0] !== undefined && installedBins.has(command[0]);
              return {
                exitCode: present ? 0 : 127,
                stderr: "",
                stdout: present ? "agy 1.2.3" : "",
              };
            }
            return { exitCode: 0, stderr: "", stdout: "" };
          },
        },
        label: "prepare-open-descriptor",
      },
      async (agyContainer) => {
        const makeAgy = (name: string) =>
          tokenDescriptor(name, {
            artifact: (arch) => ({
              executable: `/opt/foundry/bin/${name}`,
              files: [
                {
                  executable: true,
                  member: `${name}-${arch}/agy`,
                  path: `/opt/foundry/bin/${name}`,
                },
              ],
              packageName: `@example/${name}`,
              version: "1.2.3",
            }),
            expectedVersion: "1.2.3",
            pathEntries: ["/opt/foundry/agy-bin"],
            reservedEnvironment: ["AGY_TOKEN"],
          });
        const agyDescriptor = makeAgy("agy");
        expect(sandboxArtifact(agyDescriptor, "x86_64")).toMatchObject({
          executable: "/opt/foundry/bin/agy",
          version: "1.2.3",
        });
        const agyDownload = vi.fn(async () => ({
          "/opt/foundry/bin/agy": new Uint8Array([9, 8, 7]),
        }));
        const agyFirst = await prepareSandbox(agyContainer, {
          auth: { token: "agy-secret-1" },
          descriptor: agyDescriptor,
          download: agyDownload,
          harness: "agy",
          sessionId: "agy-sess-1",
          signal,
        });
        const agySecond = await prepareSandbox(agyContainer, {
          auth: { token: "agy-secret-2" },
          descriptor: agyDescriptor,
          download: agyDownload,
          harness: "agy",
          sessionId: "agy-sess-2",
          signal,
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

        const altAgyDownload = vi.fn(async () => ({
          "/opt/foundry/bin/agy-alt": new Uint8Array([4, 5, 6]),
        }));
        const agyAlt = await prepareSandbox(agyContainer, {
          auth: { token: "agy-alt-secret" },
          descriptor: makeAgy("agy-alt"),
          download: altAgyDownload,
          harness: "agy",
          sessionId: "agy-alt-sess",
          signal,
        });
        expect(
          altAgyDownload,
          "distinct descriptor with same harness name and version does not reuse cached executable"
        ).toHaveBeenCalledTimes(1);
        expect(agyAlt.executable).toBe("/opt/foundry/bin/agy-alt");
        expect(agyAlt.environment.AGY_ALT_HOME).toContain("/agy-alt");

        await expect(
          prepareSandbox(agyContainer, {
            auth: { token: "x" },
            descriptor: { ...agyDescriptor, stateDir: "../escape" },
            harness: "agy",
            sessionId: "bad-state",
            signal,
          }),
          "rejects escaping sandbox stateDir"
        ).rejects.toThrow("Invalid sandbox state directory");

        const checkSandboxAuthTyping = () =>
          prepareSandbox(agyContainer, {
            // @ts-expect-error Codex sandbox descriptor does not accept Claude OAuth credentials.
            auth: { kind: "oauth", token: "wrong-kind" },
            descriptor: SANDBOX_HARNESSES.codex,
            harness: "codex",
            sessionId: "bad-type",
            signal,
          });
        expect(typeof checkSandboxAuthTyping).toBe("function");

        await expect(
          prepareSandbox(agyContainer, {
            auth: { token: "x" },
            harness: "unknown-acp",
            sessionId: "missing-desc",
            signal,
          }),
          "rejects unknown harness without sandbox descriptor"
        ).rejects.toThrow("requires a sandbox descriptor");
      }
    );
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
      ...regularFiles,
      "/usr/local/bin/dir-only",
    ]);
    const temps = createTempDirs();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      await withFakeContainer(
        {
          driver: {
            exec: (command) => {
              execCalls.push([...command]);
              if (command[0] === "test" && command[1] === "-f") {
                const target = command[2] ?? "";
                const ok =
                  target === "/usr/local/bin/hermes"
                    ? binaryPresent
                    : regularFiles.has(target);
                return { exitCode: ok ? 0 : 1, stderr: "", stdout: "" };
              }
              if (command[0] === "test" && command[1] === "-x") {
                const target = command[2] ?? "";
                const ok =
                  target === "/usr/local/bin/hermes"
                    ? binaryPresent
                    : executablePaths.has(target);
                return { exitCode: ok ? 0 : 1, stderr: "", stdout: "" };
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
                return {
                  exitCode: 0,
                  stderr: "",
                  stdout: `shared ${sharedVersion}`,
                };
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
          },
          label: "prebaked-and-sha512",
        },
        async (container) => {
          const prepareCalls: {
            readonly executable: string;
            readonly sessionId: string;
            readonly state: string;
            readonly token: string;
          }[] = [];
          const prebakedDescriptor = tokenDescriptor("hermes", {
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
            reservedEnvironment: [
              ...TRANSPORT_TRUST_ENVIRONMENT,
              "HERMES_TOKEN",
            ],
          });

          expect(TRANSPORT_TRUST_ENVIRONMENT).toContain("HTTPS_PROXY");
          expect(() => sandboxArtifact(prebakedDescriptor, "x86_64")).toThrow(
            "does not define an artifact"
          );

          const first = await prepareSandbox(container, {
            auth: { token: "tok-1" },
            descriptor: prebakedDescriptor,
            harness: "hermes",
            sessionId: "s-1",
            signal,
          });
          const second = await prepareSandbox(container, {
            auth: { token: "tok-2" },
            descriptor: prebakedDescriptor,
            harness: "hermes",
            sessionId: "s-2",
            signal,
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
            prepareCalls.map((call) => call.sessionId),
            "prepare hook runs on every session including cache hits"
          ).toEqual(["s-1", "s-2"]);

          binaryPresent = false;
          await expect(
            prepareSandbox(container, {
              auth: { token: "tok-3" },
              descriptor: { ...prebakedDescriptor },
              harness: "hermes",
              sessionId: "s-3",
              signal,
            }),
            "fails closed when prebaked binary is missing"
          ).rejects.toThrow("missing or not executable");

          binaryPresent = true;
          versionOutput = "hermes v2.4.0";
          const vPrefixed = await prepareSandbox(container, {
            auth: { token: "tok-v" },
            descriptor: { ...prebakedDescriptor },
            harness: "hermes",
            sessionId: "s-v",
            signal,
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
              prepareSandbox(container, {
                auth: { token: "tok-4" },
                descriptor: { ...prebakedDescriptor },
                harness: "hermes",
                sessionId: `s-bad-${badVersion}`,
                signal,
              }),
              `rejects non-exact version "${badVersion}"`
            ).rejects.toThrow("does not match expected version 2.4.0");
          }

          await expect(
            prepareSandbox(container, {
              auth: { token: "tok-5" },
              descriptor: {
                ...prebakedDescriptor,
                prebakedExecutable: "relative/hermes",
              },
              harness: "hermes",
              sessionId: "s-5",
              signal,
            }),
            "rejects non-absolute prebakedExecutable"
          ).rejects.toThrow("Invalid sandbox executable path");

          await expect(
            prepareSandbox(container, {
              auth: { token: "tok-6" },
              descriptor: prebakedDescriptor,
              harness: "hermes",
              provisioning: "upload",
              sessionId: "s-6",
              signal,
            }),
            "upload provisioning without artifact fails closed"
          ).rejects.toThrow("requires an artifact builder");

          await expect(
            prepareSandbox(container, {
              auth: { token: "tok-dir" },
              descriptor: tokenDescriptor("dir-only", {
                prebakedExecutable: "/usr/local/bin/dir-only",
                provisioning: "prebaked",
              }),
              harness: "hermes-dir",
              sessionId: "s-dir-1",
              signal,
            }),
            "rejects directory path even when expectedVersion is omitted"
          ).rejects.toThrow("regular file required");

          const symlinkPrepared = await prepareSandbox(container, {
            auth: { token: "tok-link" },
            descriptor: tokenDescriptor("link", {
              prebakedExecutable: "/usr/local/bin/hermes-link",
              provisioning: "prebaked",
            }),
            harness: "hermes-link",
            sessionId: "s-link-1",
            signal,
          });
          expect(
            symlinkPrepared.executable,
            "accepts symlink pointing to an executable regular file"
          ).toBe("/usr/local/bin/hermes-link");

          await expect(
            prepareSandbox(container, {
              auth: { apiKey: "k", kind: "apiKey" },
              descriptor:
                prebakedDescriptor as unknown as SandboxDescriptor<unknown>,
              harness: "codex",
              sessionId: "s-foreign-builtin",
              signal,
            }),
            "rejects pairing a built-in harness with a foreign sandbox descriptor"
          ).rejects.toThrow(
            "cannot be paired with a foreign sandbox descriptor"
          );

          const sharedPrebaked = tokenDescriptor("shared", {
            expectedVersion: "2.0.0",
            prebakedExecutable: "/opt/foundry/bin/shared",
            provisioning: "prebaked",
          });
          expect(
            (
              await prepareSandbox(container, {
                auth: { token: "t1" },
                descriptor: sharedPrebaked,
                harness: "shared-a",
                sessionId: "shared-1",
                signal,
              })
            ).executable
          ).toBe("/opt/foundry/bin/shared");

          const makeOverwriter = (
            name: string,
            version: string,
            extraFiles: readonly {
              readonly executable: boolean;
              readonly member: string;
              readonly path: string;
            }[] = []
          ) =>
            tokenDescriptor(name, {
              artifact: () => ({
                executable: "/opt/foundry/bin/shared",
                files: [
                  {
                    executable: true,
                    member: "shared",
                    path: "/opt/foundry/bin/shared",
                  },
                  ...extraFiles,
                ],
                packageName: `@example/${name}`,
                version,
              }),
              expectedVersion: version,
            });

          await prepareSandbox(container, {
            auth: { token: "t2" },
            descriptor: makeOverwriter("shared-b", "9.9.9"),
            download: async () => {
              sharedVersion = "9.9.9";
              return { "/opt/foundry/bin/shared": new Uint8Array([9, 9, 9]) };
            },
            harness: "shared-b",
            sessionId: "shared-2",
            signal,
          });
          await expect(
            prepareSandbox(container, {
              auth: { token: "t3" },
              descriptor: sharedPrebaked,
              harness: "shared-a",
              sessionId: "shared-3",
              signal,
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
          expect(
            (
              await prepareSandbox(partialContainer, {
                auth: { token: "p1" },
                descriptor: sharedPrebaked,
                harness: "shared-a",
                sessionId: "shared-partial-1",
                signal,
              })
            ).executable
          ).toBe("/opt/foundry/bin/shared");

          copyInInterceptor = async (files) => {
            await container.files.copyIn({
              "/opt/foundry/bin/shared":
                files["/opt/foundry/bin/shared"] ?? new Uint8Array(),
            });
            sharedVersion = "8.8.8";
            throw new Error("companion file copy failed mid-batch");
          };
          await expect(
            prepareSandbox(partialContainer, {
              auth: { token: "p2" },
              descriptor: makeOverwriter("shared-p", "8.8.8", [
                {
                  executable: false,
                  member: "companion.dat",
                  path: "/opt/foundry/bin/companion.dat",
                },
              ]),
              download: async () => ({
                "/opt/foundry/bin/companion.dat": new Uint8Array([1]),
                "/opt/foundry/bin/shared": new Uint8Array([8, 8, 8]),
              }),
              harness: "shared-partial",
              sessionId: "shared-partial-2",
              signal,
            }),
            "mid-batch copyIn failure propagates original transfer error"
          ).rejects.toThrow("companion file copy failed mid-batch");
          await expect(
            prepareSandbox(partialContainer, {
              auth: { token: "p3" },
              descriptor: sharedPrebaked,
              harness: "shared-a",
              sessionId: "shared-partial-3",
              signal,
            }),
            "mid-batch copyIn failure still invalidates cached executable generation"
          ).rejects.toThrow("does not match expected version 2.0.0");

          // Concurrent upload overlapping prebaked validation must not leave stale cache populated
          sharedVersion = "2.0.0";
          const uploadEntered = Promise.withResolvers<void>();
          const releaseUpload = Promise.withResolvers<void>();
          copyInInterceptor = async (files) => {
            uploadEntered.resolve();
            await releaseUpload.promise;
            await container.files.copyIn(files);
            sharedVersion = "7.7.7";
          };
          const uploadTask = prepareSandbox(partialContainer, {
            auth: { token: "c1" },
            descriptor: makeOverwriter("shared-c", "7.7.7"),
            download: async () => ({
              "/opt/foundry/bin/shared": new Uint8Array([7, 7, 7]),
            }),
            harness: "shared-concurrent",
            sessionId: "shared-concurrent-1",
            signal,
          });
          await uploadEntered.promise;
          await prepareSandbox(partialContainer, {
            auth: { token: "c2" },
            descriptor: sharedPrebaked,
            harness: "shared-a",
            sessionId: "shared-concurrent-2",
            signal,
          });
          releaseUpload.resolve();
          await uploadTask;
          await expect(
            prepareSandbox(partialContainer, {
              auth: { token: "c3" },
              descriptor: sharedPrebaked,
              harness: "shared-a",
              sessionId: "shared-concurrent-3",
              signal,
            }),
            "post-upload check revalidates instead of serving cache populated during suspended copyIn"
          ).rejects.toThrow("does not match expected version 2.0.0");
        }
      );

      const archiveDir = temps.tempDir("marbles-archive-test-");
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
          | { readonly sha512: string; readonly url: string },
        releaseBaseURL = releaseBase
      ) =>
        tokenDescriptor("archive", {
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
          expectedVersion: "1.0.0",
          releaseBaseURL,
        });

      await withFakeContainer(
        {
          driver: {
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
          },
          label: "archive-checksum",
        },
        async (archiveContainer) => {
          fetchSpy.mockImplementation(
            async () => new Response(tarballBytes, { status: 200 })
          );
          const url = `${releaseBase}cli-x64.tar.gz`;
          for (const [harness, archive] of [
            ["archive-sha512-hex", { sha512: sha512Hex.toUpperCase(), url }],
            ["archive-sha512-sri", { sha512: sha512Sri, url }],
            ["archive-sha256", { sha256: sha256Hex.toUpperCase(), url }],
          ] as const) {
            const res = await prepareSandbox(archiveContainer, {
              auth: { token: harness },
              descriptor: makeArchiveDescriptor(archive),
              harness,
              sessionId: harness,
              signal,
            });
            expect(res.executable).toBe("/opt/foundry/bin/archive-cli");
          }

          await expect(
            prepareSandbox(archiveContainer, {
              auth: { token: "k4" },
              descriptor: makeArchiveDescriptor({
                sha512: "0".repeat(128),
                url,
              }),
              harness: "archive-sha512-mismatch",
              sessionId: "a-4",
              signal,
            }),
            "fails closed on sha512 digest mismatch"
          ).rejects.toThrow("integrity check failed");

          await expect(
            prepareSandbox(archiveContainer, {
              auth: { token: "k5" },
              descriptor: makeArchiveDescriptor({
                sha512: "not-a-valid-digest",
                url,
              }),
              harness: "archive-sha512-malformed",
              sessionId: "a-5",
              signal,
            }),
            "fails closed on malformed sha512 checksum"
          ).rejects.toThrow("sha512 checksum is invalid");

          await expect(
            prepareSandbox(archiveContainer, {
              auth: { token: "k6" },
              descriptor: makeArchiveDescriptor(
                {
                  sha512: sha512Hex,
                  url: "https://releases.example.com/cli-evil/cli-x64.tar.gz",
                },
                "https://releases.example.com/cli"
              ),
              harness: "archive-url-boundary",
              sessionId: "a-6",
              signal,
            }),
            "rejects sibling-prefix URL bypass against releaseBaseURL without trailing slash"
          ).rejects.toThrow("pinned official release");

          fetchSpy.mockClear();
          for (const badMember of [
            "../escape",
            "/etc/passwd",
            "--checkpoint=1",
            "dir/../cli",
          ]) {
            await expect(
              prepareSandbox(archiveContainer, {
                auth: { token: `bad-${badMember}` },
                descriptor: tokenDescriptor("bad-member", {
                  artifact: () => ({
                    archive: { sha512: sha512Hex, url },
                    executable: "/opt/foundry/bin/archive-cli",
                    files: [
                      {
                        executable: true,
                        member: badMember,
                        path: "/opt/foundry/bin/archive-cli",
                      },
                    ],
                    packageName: "@example/archive-cli",
                    version: "1.0.0",
                  }),
                  expectedVersion: "1.0.0",
                  releaseBaseURL: releaseBase,
                }),
                harness: `archive-bad-member-${badMember}`,
                sessionId: `bm-${badMember}`,
                signal,
              }),
              `rejects unsafe tar member "${badMember}"`
            ).rejects.toThrow("Invalid CLI archive member");
          }
          expect(
            fetchSpy,
            "invalid archive members rejected before fetching"
          ).not.toHaveBeenCalled();

          const symlinkDir = temps.tempDir("marbles-symlink-tar-");
          const outsideSecret = join(
            temps.tempDir("marbles-outside-"),
            "secret"
          );
          writeFileSync(outsideSecret, "do-not-read");
          symlinkSync(outsideSecret, join(symlinkDir, "cli"));
          const symlinkTarPath = join(symlinkDir, "symlink.tar.gz");
          execFileSync("tar", [
            "-czf",
            symlinkTarPath,
            "-C",
            symlinkDir,
            "cli",
          ]);
          const symlinkTarBytes = new Uint8Array(readFileSync(symlinkTarPath));
          const symlinkSha512 = createHash("sha512")
            .update(symlinkTarBytes)
            .digest("hex");
          fetchSpy.mockImplementation(
            async () => new Response(symlinkTarBytes, { status: 200 })
          );
          await expect(
            prepareSandbox(archiveContainer, {
              auth: { token: "k7" },
              descriptor: makeArchiveDescriptor({
                sha512: symlinkSha512,
                url,
              }),
              harness: "archive-symlink-member",
              sessionId: "a-7",
              signal,
            }),
            "rejects symlink tar member escaping extraction directory"
          ).rejects.toThrow("must be a regular file");

          fetchSpy.mockClear();
          for (const badVersion of [
            "1.0.0/../../other",
            "1.0.0?foo=bar",
            "1.0.0#frag",
            "../1.0.0",
          ]) {
            await expect(
              prepareSandbox(archiveContainer, {
                auth: { token: `ver-${badVersion}` },
                descriptor: tokenDescriptor("bad-version", {
                  artifact: () => ({
                    executable: "/opt/foundry/bin/archive-cli",
                    files: [
                      {
                        executable: true,
                        member: "cli",
                        path: "/opt/foundry/bin/archive-cli",
                      },
                    ],
                    packageName: "@example/archive-cli",
                    version: badVersion,
                  }),
                  expectedVersion: "1.0.0",
                }),
                harness: `npm-bad-version-${badVersion}`,
                sessionId: `bv-${badVersion}`,
                signal,
              }),
              `rejects invalid package version "${badVersion}"`
            ).rejects.toThrow("Invalid CLI package version");
          }
          expect(
            fetchSpy,
            "invalid package versions rejected before fetching"
          ).not.toHaveBeenCalled();

          const seenUrls: string[] = [];
          fetchSpy.mockImplementation(async (input) => {
            const requested = String(input);
            seenUrls.push(requested);
            if (requested.endsWith(".tgz")) {
              return new Response(tarballBytes, { status: 200 });
            }
            return new Response(
              JSON.stringify({
                dist: {
                  integrity: sha512Sri,
                  tarball:
                    "https://registry.npmjs.org/@example/archive-cli/-/archive-cli-1.0.0.tgz",
                },
              }),
              { headers: { "content-type": "application/json" }, status: 200 }
            );
          });
          await prepareSandbox(archiveContainer, {
            auth: { token: "k8" },
            descriptor: tokenDescriptor("encoded-version", {
              artifact: () => ({
                executable: "/opt/foundry/bin/archive-cli",
                files: [
                  {
                    executable: true,
                    member: "cli",
                    path: "/opt/foundry/bin/archive-cli",
                  },
                ],
                packageName: "@example/archive-cli",
                version: "1.0.0+build.1",
              }),
              expectedVersion: "1.0.0",
            }),
            harness: "npm-encoded-version",
            sessionId: "a-8",
            signal,
          });
          expect(
            seenUrls[0],
            "npm registry request URL-encodes valid package version"
          ).toBe(
            "https://registry.npmjs.org/%40example%2Farchive-cli/1.0.0%2Bbuild.1"
          );
        }
      );
    } finally {
      fetchSpy.mockRestore();
      temps.cleanup();
    }
  });
});

describe("sandbox environments", () => {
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

describe("sandbox authentication", () => {
  it("prefers the session's key and refuses a blank credential", async () => {
    for (const [harness, variable] of [
      ["claude-code", "ANTHROPIC_BASE_URL"],
      ["codex", "OPENAI_BASE_URL"],
    ] as const) {
      await expect(
        sandboxAuth(harness, { env: { [variable]: "relative-endpoint" } })
      ).rejects.toThrow(`Invalid ${variable} for sandbox sessions`);
    }
    await expect(
      sandboxAuth("codex", { apiKey: "key", oauthToken: "ignored" })
    ).resolves.toEqual({ apiKey: "key", kind: "apiKey" });
    await expect(sandboxAuth("claude-code", { apiKey: "  " })).rejects.toThrow(
      "claude-code requires explicit per-session authentication"
    );
    await expect(
      sandboxAuth("claude-code", { oauthToken: "explicit" })
    ).resolves.toEqual({ kind: "oauth", token: "explicit" });
    await expect(
      sandboxAuth("claude-code", { oauthToken: " " })
    ).rejects.toThrow("explicit per-session authentication");
    await expect(sandboxAuth("codex", { apiKey: "\t " })).rejects.toThrow(
      "codex requires explicit per-session authentication"
    );
  });

  it("authenticates through descriptor options and falls through for an empty key", async () => {
    const tokens = { accessToken: "access", chatgptAccountId: "account" };
    const authenticators = {
      "claude-code": vi.fn(async ({ oauthToken }: { oauthToken?: string }) => ({
        kind: "oauth" as const,
        token: oauthToken ?? "supplied",
      })),
      codex: vi.fn(async () => ({ kind: "chatgpt" as const, tokens })),
      pi: vi.fn(async () => ({ apiKey: "pi-key", kind: "apiKey" as const })),
    };
    await expect(
      sandboxAuth("codex", { apiKey: "" }, authenticators)
    ).resolves.toEqual({ kind: "chatgpt", tokens });
    await expect(
      sandboxAuth(
        "claude-code",
        { apiKey: "", oauthToken: "explicit" },
        authenticators
      )
    ).resolves.toEqual({ kind: "oauth", token: "explicit" });
    await expect(
      sandboxAuth("claude-code", {}, authenticators)
    ).resolves.toEqual({ kind: "oauth", token: "supplied" });
    await expect(
      sandboxAuth("codex", { apiKey: "key" }, authenticators)
    ).resolves.toEqual({ apiKey: "key", kind: "apiKey" });
    await expect(
      sandboxAuth(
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
