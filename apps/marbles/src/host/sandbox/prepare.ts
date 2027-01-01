import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { execFileRecorded } from "@foundry/lib/node/spawn-record";
import type { Container } from "@foundry/sandbox";
import { z } from "zod";
import { SANDBOX_HARNESSES } from "~/host/sandbox/credentials";
import {
  assertSafeContainerEnvironment,
  CLI_HARNESSES,
  type CliHarness,
  isCliHarness,
  isSandboxArchitecture,
  type SandboxArchive,
  type SandboxArtifact,
  type SandboxDescriptor,
  type SandboxProvisioningMode,
  TRUSTED_PREPARE_ENVIRONMENT,
} from "~/lib/managers/cli-harnesses";

const execute = execFileRecorded;
const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const SHA512_HEX_PATTERN = /^[0-9a-fA-F]{128}$/;
const SHA512_SRI_PATTERN = /^sha512-([A-Za-z0-9+/]{86}==)$/;
const REGEX_META_PATTERN = /[.*+?^${}()|[\]\\]/g;
const PACKAGE_VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;
const manifestSchema = z.object({
  dist: z.object({
    integrity: z.string().startsWith("sha512-"),
    tarball: z.url(),
  }),
});

export function sandboxArtifact(
  harness: CliHarness | Pick<SandboxDescriptor<unknown>, "artifact">,
  architecture: string
): SandboxArtifact {
  const machine = architecture.trim();
  if (!isSandboxArchitecture(machine)) {
    throw new Error(`Unsupported sandbox architecture: ${machine}`);
  }
  const descriptor =
    typeof harness === "string" ? CLI_HARNESSES[harness] : harness;
  if (descriptor.artifact === undefined) {
    throw new Error("Sandbox harness descriptor does not define an artifact.");
  }
  return descriptor.artifact(machine);
}

function assertValidArchiveMember(member: string): string {
  if (
    member.length === 0 ||
    member.startsWith("-") ||
    member.startsWith("/") ||
    member.includes("\\") ||
    member.includes("\0") ||
    member.includes("\n") ||
    member.includes("\r") ||
    member
      .split("/")
      .some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error(`Invalid CLI archive member: "${member}".`);
  }
  return member;
}

function assertValidPackageVersion(version: string): string {
  if (!PACKAGE_VERSION_PATTERN.test(version) || version.includes("..")) {
    throw new Error(`Invalid CLI package version: "${version}".`);
  }
  return version;
}

function isInsideDirectory(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

async function downloadSandboxCli(
  artifact: SandboxArtifact,
  signal: AbortSignal,
  releaseBaseURL?: string
): Promise<Readonly<Record<string, Uint8Array>>> {
  const members = artifact.files.map((file) =>
    assertValidArchiveMember(file.member)
  );
  const archive = await fetchSandboxArchive(artifact, signal, releaseBaseURL);
  if (artifact.files.length === 0) {
    return {};
  }
  const temporary = await mkdtemp(join(tmpdir(), "marbles-cli-"));
  try {
    const path = join(temporary, "cli.tgz");
    const extractDir = join(temporary, "extract");
    await mkdir(extractDir);
    await writeFile(path, archive);
    await execute("tar", ["-xzf", path, "-C", extractDir, "--", ...members], {
      signal,
    });
    const realExtractDir = await realpath(extractDir);
    const files: Record<string, Uint8Array> = {};
    for (const file of artifact.files) {
      const target = resolve(extractDir, file.member);
      if (!isInsideDirectory(extractDir, target)) {
        throw new Error(
          `CLI archive member "${file.member}" escapes extraction directory.`
        );
      }
      const info = await lstat(target);
      if (!info.isFile()) {
        throw new Error(
          `CLI archive member "${file.member}" must be a regular file.`
        );
      }
      const realTarget = await realpath(target);
      if (!isInsideDirectory(realExtractDir, realTarget)) {
        throw new Error(
          `CLI archive member "${file.member}" escapes extraction directory.`
        );
      }
      files[file.path] = await readFile(realTarget);
    }
    return files;
  } finally {
    await rm(temporary, { force: true, recursive: true });
  }
}

function parseArchiveChecksum(archive: SandboxArchive): {
  readonly algorithm: "sha256" | "sha512";
  readonly encoding: "hex" | "base64";
  readonly expected: string;
} {
  if ("sha512" in archive) {
    const value = archive.sha512.trim();
    if (SHA512_HEX_PATTERN.test(value)) {
      return {
        algorithm: "sha512",
        encoding: "hex",
        expected: value.toLowerCase(),
      };
    }
    const sriMatch = SHA512_SRI_PATTERN.exec(value);
    if (sriMatch?.[1] !== undefined) {
      return {
        algorithm: "sha512",
        encoding: "base64",
        expected: sriMatch[1],
      };
    }
    throw new Error("CLI archive sha512 checksum is invalid.");
  }
  const value = archive.sha256.trim();
  if (!SHA256_HEX_PATTERN.test(value)) {
    throw new Error("CLI archive sha256 checksum is invalid.");
  }
  return {
    algorithm: "sha256",
    encoding: "hex",
    expected: value.toLowerCase(),
  };
}

function matchesExpectedVersion(
  stdout: string,
  expectedVersion: string
): boolean {
  const escaped = expectedVersion.replace(REGEX_META_PATTERN, "\\$&");
  const prefix = expectedVersion.startsWith("v") ? "" : "v?";
  return new RegExp(
    `(?:^|[^0-9A-Za-z._-])${prefix}${escaped}(?=$|[^0-9A-Za-z._-])`
  ).test(stdout);
}

function isAllowedReleaseUrl(source: URL, releaseBaseURL?: string): boolean {
  if (source.protocol !== "https:" || !releaseBaseURL) {
    return false;
  }
  const base = URL.parse(releaseBaseURL);
  if (base === null || base.protocol !== "https:") {
    return false;
  }
  if (source.origin !== base.origin) {
    return false;
  }
  const basePath = base.pathname.endsWith("/")
    ? base.pathname
    : `${base.pathname}/`;
  return source.pathname.startsWith(basePath);
}

async function fetchSandboxArchive(
  artifact: SandboxArtifact,
  signal: AbortSignal,
  releaseBaseURL?: string
): Promise<Uint8Array> {
  let url: string;
  let expected: string;
  let algorithm: "sha256" | "sha512";
  let encoding: "hex" | "base64";
  if (artifact.archive) {
    const source = new URL(artifact.archive.url);
    if (!isAllowedReleaseUrl(source, releaseBaseURL)) {
      throw new Error(
        "CLI archive must come from its pinned official release."
      );
    }
    url = source.href;
    ({ algorithm, encoding, expected } = parseArchiveChecksum(
      artifact.archive
    ));
  } else {
    const version = assertValidPackageVersion(artifact.version);
    const response = await fetch(
      `https://registry.npmjs.org/${encodeURIComponent(artifact.packageName)}/${encodeURIComponent(version)}`,
      { signal }
    );
    if (!response.ok) {
      throw new Error(`CLI metadata fetch failed: HTTP ${response.status}`);
    }
    const { dist } = manifestSchema.parse(await response.json());
    const source = new URL(dist.tarball);
    if (
      source.protocol !== "https:" ||
      source.hostname !== "registry.npmjs.org"
    ) {
      throw new Error("CLI archive must come from the npm registry.");
    }
    url = source.href;
    expected = dist.integrity.slice("sha512-".length);
    algorithm = "sha512";
    encoding = "base64";
  }
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`CLI archive fetch failed: HTTP ${response.status}`);
  }
  const archive = new Uint8Array(await response.arrayBuffer());
  const actual = createHash(algorithm).update(archive).digest(encoding);
  if (actual !== expected) {
    throw new Error("CLI archive integrity check failed.");
  }
  return archive;
}

export interface PreparedSandbox {
  readonly environment: Readonly<Record<string, string>>;
  readonly executable: string;
}

export interface PrepareSandboxOptions<Auth = unknown> {
  readonly auth: Auth;
  readonly descriptor?: SandboxDescriptor<Auth>;
  readonly download?: typeof downloadSandboxCli;
  readonly harness: string;
  readonly preinstalledExecutable?: string;
  readonly provisioning?: SandboxProvisioningMode;
  readonly sessionId: string;
  readonly signal: AbortSignal;
}

interface CachedExecutable {
  readonly descriptor: SandboxDescriptor<unknown>;
  readonly executable: string;
  readonly paths: readonly string[];
}

interface ContainerCache {
  readonly entries: Map<string, CachedExecutable>;
  epoch: number;
}

const preparedHarnesses = new WeakMap<Container, ContainerCache>();

function containerCache(container: Container): ContainerCache {
  let state = preparedHarnesses.get(container);
  if (state === undefined) {
    state = { entries: new Map(), epoch: 0 };
    preparedHarnesses.set(container, state);
  }
  return state;
}

function invalidatePreparedPaths(
  container: Container,
  paths: readonly string[]
): number {
  const state = containerCache(container);
  state.epoch += 1;
  const touched = new Set(paths);
  for (const [key, entry] of state.entries) {
    if (
      touched.has(entry.executable) ||
      entry.paths.some((path) => touched.has(path))
    ) {
      state.entries.delete(key);
    }
  }
  return state.epoch;
}

function getCachedPreparedExecutable(
  container: Container,
  descriptor: SandboxDescriptor<unknown>,
  cacheKey: string
): string | undefined {
  const cached = preparedHarnesses.get(container)?.entries.get(cacheKey);
  return cached?.descriptor === descriptor ? cached.executable : undefined;
}

function cachePreparedExecutable(
  container: Container,
  descriptor: SandboxDescriptor<unknown>,
  cacheKey: string,
  executable: string,
  expectedEpoch: number,
  paths: readonly string[] = [executable]
): void {
  const state = containerCache(container);
  if (state.epoch !== expectedEpoch) {
    return;
  }
  state.entries.set(cacheKey, { descriptor, executable, paths });
}

function assertValidStateDir(stateDir: string): void {
  if (
    stateDir.length === 0 ||
    stateDir.startsWith("/") ||
    stateDir.split("/").some((segment) => segment === "" || segment === "..")
  ) {
    throw new Error(`Invalid sandbox state directory: "${stateDir}".`);
  }
}

function assertValidExecutablePath(
  executable: string,
  harness: string
): string {
  if (
    !executable.startsWith("/") ||
    executable.includes("\0") ||
    executable.includes("\n") ||
    executable.includes("\r")
  ) {
    throw new Error(
      `Invalid sandbox executable path for "${harness}": "${executable}".`
    );
  }
  return executable;
}

async function preparePrebakedSandbox(
  container: Container,
  descriptor: SandboxDescriptor<unknown>,
  executable: string,
  options: {
    readonly harness: string;
    readonly provisioning: SandboxProvisioningMode;
    readonly signal: AbortSignal;
    readonly state: string;
  },
  exec: (argv: string[]) => Promise<string>
): Promise<string> {
  const validExecutable = assertValidExecutablePath(
    executable,
    options.harness
  );
  const cacheKey = `${options.harness}:${options.provisioning}:${validExecutable}:${descriptor.expectedVersion ?? ""}`;
  await exec(["mkdir", "-p", `${options.state}/${descriptor.stateDir}`]);
  const cached = getCachedPreparedExecutable(container, descriptor, cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const validatedEpoch = containerCache(container).epoch;
  const regularFile = await container.commands.exec(
    ["test", "-f", validExecutable],
    { environment: TRUSTED_PREPARE_ENVIRONMENT, signal: options.signal }
  );
  const executableFile =
    regularFile.exitCode === 0
      ? await container.commands.exec(["test", "-x", validExecutable], {
          environment: TRUSTED_PREPARE_ENVIRONMENT,
          signal: options.signal,
        })
      : { exitCode: 1 };
  if (regularFile.exitCode !== 0 || executableFile.exitCode !== 0) {
    throw new Error(
      `Pre-baked sandbox CLI for "${options.harness}" is missing or not executable (regular file required) at "${validExecutable}".`
    );
  }
  if (descriptor.expectedVersion !== undefined) {
    const version = await container.commands.exec(
      [validExecutable, "--version"],
      { environment: TRUSTED_PREPARE_ENVIRONMENT, signal: options.signal }
    );
    if (
      version.exitCode !== 0 ||
      !matchesExpectedVersion(version.stdout, descriptor.expectedVersion)
    ) {
      throw new Error(
        `Pre-baked sandbox CLI for "${options.harness}" does not match expected version ${descriptor.expectedVersion}.`
      );
    }
  }
  cachePreparedExecutable(
    container,
    descriptor,
    cacheKey,
    validExecutable,
    validatedEpoch
  );
  return validExecutable;
}

async function prepareArtifactSandbox(
  container: Container,
  descriptor: SandboxDescriptor<unknown>,
  options: {
    readonly download?: typeof downloadSandboxCli;
    readonly harness: string;
    readonly provisioning: SandboxProvisioningMode;
    readonly signal: AbortSignal;
    readonly state: string;
  },
  exec: (argv: string[]) => Promise<string>
): Promise<string> {
  const cacheKey = `${options.harness}:${options.provisioning}:${descriptor.expectedVersion ?? ""}`;
  const cached = getCachedPreparedExecutable(container, descriptor, cacheKey);
  if (cached !== undefined) {
    await exec(["mkdir", "-p", `${options.state}/${descriptor.stateDir}`]);
    return cached;
  }

  let validatedEpoch = containerCache(container).epoch;
  const artifact = sandboxArtifact(descriptor, await exec(["uname", "-m"]));
  const expectedVersion = descriptor.expectedVersion ?? artifact.version;
  await exec([
    "mkdir",
    "-p",
    "/opt/foundry/bin",
    `${options.state}/${descriptor.stateDir}`,
  ]);
  const exists = await container.commands.exec(
    ["sh", "-c", 'test -x "$1"', "check-cli", artifact.executable],
    { environment: TRUSTED_PREPARE_ENVIRONMENT, signal: options.signal }
  );
  const installed =
    exists.exitCode === 0
      ? await container.commands.exec([artifact.executable, "--version"], {
          environment: TRUSTED_PREPARE_ENVIRONMENT,
          signal: options.signal,
        })
      : { exitCode: 127, stdout: "" };
  const supportsPresent = await container.commands.exec(
    [
      "sh",
      "-c",
      'for file do test -r "$file" || exit 1; done',
      "check-files",
      ...artifact.files.map((file) => file.path),
    ],
    { environment: TRUSTED_PREPARE_ENVIRONMENT, signal: options.signal }
  );
  if (
    installed.exitCode !== 0 ||
    !matchesExpectedVersion(installed.stdout, expectedVersion) ||
    supportsPresent.exitCode !== 0
  ) {
    if (options.provisioning === "prebaked") {
      throw new Error(
        `Pre-baked sandbox CLI for "${options.harness}" is missing or does not match expected version ${expectedVersion}.`
      );
    }
    const files = await (options.download ?? downloadSandboxCli)(
      artifact,
      options.signal,
      descriptor.releaseBaseURL
    );
    const writtenPaths = [...Object.keys(files), artifact.executable];
    invalidatePreparedPaths(container, writtenPaths);
    try {
      await container.files.copyIn(files);
    } finally {
      validatedEpoch = invalidatePreparedPaths(container, writtenPaths);
    }
    for (const file of artifact.files) {
      await exec(["chmod", file.executable ? "755" : "644", file.path]);
    }
    if (
      !matchesExpectedVersion(
        await exec([artifact.executable, "--version"]),
        expectedVersion
      )
    ) {
      throw new Error(
        "Sandbox CLI version does not match the pinned host transport."
      );
    }
  }
  cachePreparedExecutable(
    container,
    descriptor,
    cacheKey,
    artifact.executable,
    validatedEpoch,
    [...artifact.files.map((file) => file.path), artifact.executable]
  );
  return artifact.executable;
}

export async function prepareSandbox<Auth = unknown>(
  container: Container,
  options: PrepareSandboxOptions<Auth>
): Promise<PreparedSandbox> {
  const exec = async (argv: string[]) => {
    const result = await container.commands.exec(argv, {
      environment: TRUSTED_PREPARE_ENVIRONMENT,
      signal: options.signal,
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `Sandbox preparation command failed (${argv[0]}, exit ${result.exitCode}).`
      );
    }
    return result.stdout;
  };
  const provided = options.descriptor as SandboxDescriptor<unknown> | undefined;
  if (
    isCliHarness(options.harness) &&
    provided !== undefined &&
    provided !==
      (CLI_HARNESSES[options.harness] as SandboxDescriptor<unknown>) &&
    provided !==
      (SANDBOX_HARNESSES[options.harness] as SandboxDescriptor<unknown>)
  ) {
    throw new Error(
      `Built-in harness "${options.harness}" cannot be paired with a foreign sandbox descriptor.`
    );
  }
  const descriptor =
    provided ??
    (isCliHarness(options.harness)
      ? (CLI_HARNESSES[options.harness] as SandboxDescriptor<unknown>)
      : undefined);
  if (descriptor === undefined) {
    throw new Error(
      `Sandbox harness "${options.harness}" requires a sandbox descriptor.`
    );
  }
  assertSafeContainerEnvironment(options.harness, container.env, descriptor);
  assertValidStateDir(descriptor.stateDir);
  const state = `/var/lib/foundry/sessions/${createHash("sha256").update(options.sessionId).digest("hex")}`;
  const provisioning =
    options.provisioning ?? descriptor.provisioning ?? "auto";
  const explicitPrebaked =
    provisioning === "prebaked"
      ? (descriptor.prebakedExecutable ?? descriptor.executable)
      : undefined;

  let executable: string;
  if (options.preinstalledExecutable !== undefined) {
    executable = assertValidExecutablePath(
      options.preinstalledExecutable,
      options.harness
    );
    await exec(["mkdir", "-p", `${state}/${descriptor.stateDir}`]);
  } else if (provisioning === "prebaked" && explicitPrebaked !== undefined) {
    executable = await preparePrebakedSandbox(
      container,
      descriptor,
      explicitPrebaked,
      {
        harness: options.harness,
        provisioning,
        signal: options.signal,
        state,
      },
      exec
    );
  } else if (descriptor.artifact === undefined) {
    throw new Error(
      provisioning === "prebaked"
        ? `Pre-baked sandbox harness "${options.harness}" requires prebakedExecutable, executable, or artifact.`
        : `Sandbox harness "${options.harness}" requires an artifact builder for "${provisioning}" provisioning.`
    );
  } else {
    executable = await prepareArtifactSandbox(
      container,
      descriptor,
      {
        ...(options.download === undefined
          ? {}
          : { download: options.download }),
        harness: options.harness,
        provisioning,
        signal: options.signal,
        state,
      },
      exec
    );
  }

  await descriptor.prepare?.({
    auth: options.auth as never,
    container,
    executable,
    sessionId: options.sessionId,
    signal: options.signal,
    state,
  });
  return {
    environment: {
      HOME: state,
      LANG: "C.UTF-8",
      PATH: [
        "/opt/foundry/bin",
        ...(descriptor.pathEntries ?? []),
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
      ].join(":"),
      ...descriptor.env(state, options.auth as never),
    },
    executable,
  };
}
