import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileRecorded } from "@foundry/lib/node/spawn-record";
import type { Container } from "@foundry/sandbox";
import { z } from "zod";
import {
  assertSafeContainerEnvironment,
  CLI_HARNESSES,
  type CliHarness,
  type GuestArchive,
  type GuestArtifact,
  type GuestAuth,
  type GuestDescriptor,
  type GuestProvisioningMode,
  isCliHarness,
  isGuestArchitecture,
  TRUSTED_PREPARE_ENVIRONMENT,
} from "~/lib/managers/cli-harnesses";

const execute = execFileRecorded;
const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const SHA512_HEX_PATTERN = /^[0-9a-fA-F]{128}$/;
const SHA512_SRI_PATTERN = /^sha512-([A-Za-z0-9+/]{86}==)$/;
const REGEX_META_PATTERN = /[.*+?^${}()|[\]\\]/g;
const manifestSchema = z.object({
  dist: z.object({
    integrity: z.string().startsWith("sha512-"),
    tarball: z.url(),
  }),
});

export function guestArtifact(
  harness: CliHarness | Pick<GuestDescriptor<unknown>, "artifact">,
  architecture: string
): GuestArtifact {
  const machine = architecture.trim();
  if (!isGuestArchitecture(machine)) {
    throw new Error(`Unsupported guest architecture: ${machine}`);
  }
  const descriptor =
    typeof harness === "string" ? CLI_HARNESSES[harness] : harness;
  if (descriptor.artifact === undefined) {
    throw new Error("Guest harness descriptor does not define an artifact.");
  }
  return descriptor.artifact(machine);
}

async function downloadGuestCli(
  artifact: GuestArtifact,
  signal: AbortSignal,
  releaseBaseURL?: string
): Promise<Readonly<Record<string, Uint8Array>>> {
  const archive = await fetchGuestArchive(artifact, signal, releaseBaseURL);
  const temporary = await mkdtemp(join(tmpdir(), "marbles-cli-"));
  try {
    const path = join(temporary, "cli.tgz");
    await writeFile(path, archive);
    await execute(
      "tar",
      [
        "-xzf",
        path,
        "-C",
        temporary,
        ...artifact.files.map((file) => file.member),
      ],
      { signal }
    );
    const files: Record<string, Uint8Array> = {};
    for (const file of artifact.files) {
      files[file.path] = await readFile(join(temporary, file.member));
    }
    return files;
  } finally {
    await rm(temporary, { force: true, recursive: true });
  }
}

function parseArchiveChecksum(archive: GuestArchive): {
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

async function fetchGuestArchive(
  artifact: GuestArtifact,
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
    const response = await fetch(
      `https://registry.npmjs.org/${encodeURIComponent(artifact.packageName)}/${artifact.version}`,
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

export interface PreparedGuest {
  readonly environment: Readonly<Record<string, string>>;
  readonly executable: string;
}

interface PrepareGuestBaseOptions {
  readonly download?: typeof downloadGuestCli;
  readonly preinstalledExecutable?: string;
  readonly provisioning?: GuestProvisioningMode;
  readonly sessionId: string;
  readonly signal: AbortSignal;
}

interface PrepareBuiltinGuestOptions<H extends CliHarness = CliHarness>
  extends PrepareGuestBaseOptions {
  readonly auth: GuestAuth<H>;
  readonly guest?: GuestDescriptor<GuestAuth<H>>;
  readonly harness: H;
}

interface PrepareCustomGuestOptions<H extends string, Auth>
  extends PrepareGuestBaseOptions {
  readonly auth: Auth;
  readonly guest: GuestDescriptor<Auth>;
  readonly harness: H extends CliHarness ? never : H;
}

type DynamicHarness<H extends string> = string extends H ? string : never;

interface PrepareDynamicGuestOptions<H extends string = string>
  extends PrepareGuestBaseOptions {
  readonly auth: unknown;
  readonly guest?: GuestDescriptor<unknown>;
  readonly harness: DynamicHarness<H>;
}

interface CachedPreparedExecutable {
  readonly executable: string;
  readonly generation: number;
}

const containerPathGenerations = new WeakMap<Container, Map<string, number>>();

const preparedHarnesses = new WeakMap<
  Container,
  WeakMap<GuestDescriptor<unknown>, Map<string, CachedPreparedExecutable>>
>();

function currentPathGeneration(container: Container, path: string): number {
  return containerPathGenerations.get(container)?.get(path) ?? 0;
}

function bumpPathGenerations(
  container: Container,
  paths: readonly string[]
): void {
  let generations = containerPathGenerations.get(container);
  if (generations === undefined) {
    generations = new Map();
    containerPathGenerations.set(container, generations);
  }
  for (const path of new Set(paths)) {
    generations.set(path, (generations.get(path) ?? 0) + 1);
  }
}

function getCachedPreparedExecutable(
  container: Container,
  descriptor: GuestDescriptor<unknown>,
  cacheKey: string
): string | undefined {
  const cached = preparedHarnesses
    .get(container)
    ?.get(descriptor)
    ?.get(cacheKey);
  if (cached === undefined) {
    return undefined;
  }
  if (
    cached.generation !== currentPathGeneration(container, cached.executable)
  ) {
    return undefined;
  }
  return cached.executable;
}

function cachePreparedExecutable(
  container: Container,
  descriptor: GuestDescriptor<unknown>,
  cacheKey: string,
  executable: string
): void {
  let byDescriptor = preparedHarnesses.get(container);
  if (byDescriptor === undefined) {
    byDescriptor = new WeakMap();
    preparedHarnesses.set(container, byDescriptor);
  }
  let cached = byDescriptor.get(descriptor);
  if (cached === undefined) {
    cached = new Map();
    byDescriptor.set(descriptor, cached);
  }
  cached.set(cacheKey, {
    executable,
    generation: currentPathGeneration(container, executable),
  });
}

function assertValidStateDir(stateDir: string): void {
  if (
    stateDir.length === 0 ||
    stateDir.startsWith("/") ||
    stateDir.split("/").some((segment) => segment === "" || segment === "..")
  ) {
    throw new Error(`Invalid guest state directory: "${stateDir}".`);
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
      `Invalid guest executable path for "${harness}": "${executable}".`
    );
  }
  return executable;
}

async function preparePrebakedGuest(
  container: Container,
  descriptor: GuestDescriptor<unknown>,
  executable: string,
  options: {
    readonly harness: string;
    readonly provisioning: GuestProvisioningMode;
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
      `Pre-baked guest CLI for "${options.harness}" is missing or not executable (regular file required) at "${validExecutable}".`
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
        `Pre-baked guest CLI for "${options.harness}" does not match expected version ${descriptor.expectedVersion}.`
      );
    }
  }
  cachePreparedExecutable(container, descriptor, cacheKey, validExecutable);
  return validExecutable;
}

async function prepareArtifactGuest(
  container: Container,
  descriptor: GuestDescriptor<unknown>,
  options: {
    readonly download?: typeof downloadGuestCli;
    readonly harness: string;
    readonly provisioning: GuestProvisioningMode;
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

  const artifact = guestArtifact(descriptor, await exec(["uname", "-m"]));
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
        `Pre-baked guest CLI for "${options.harness}" is missing or does not match expected version ${expectedVersion}.`
      );
    }
    const files = await (options.download ?? downloadGuestCli)(
      artifact,
      options.signal,
      descriptor.releaseBaseURL
    );
    try {
      await container.files.copyIn(files);
    } finally {
      bumpPathGenerations(container, [
        ...Object.keys(files),
        artifact.executable,
      ]);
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
        "Guest CLI version does not match the pinned host transport."
      );
    }
  }
  cachePreparedExecutable(container, descriptor, cacheKey, artifact.executable);
  return artifact.executable;
}

export function prepareGuest<H extends CliHarness>(
  container: Container,
  options: PrepareBuiltinGuestOptions<H>
): Promise<PreparedGuest>;
export function prepareGuest<H extends string, Auth>(
  container: Container,
  options: PrepareCustomGuestOptions<H, Auth>
): Promise<PreparedGuest>;
export function prepareGuest<H extends string>(
  container: Container,
  options: PrepareDynamicGuestOptions<H>
): Promise<PreparedGuest>;
export async function prepareGuest(
  container: Container,
  options:
    | PrepareBuiltinGuestOptions
    | PrepareCustomGuestOptions<string, unknown>
    | PrepareDynamicGuestOptions
): Promise<PreparedGuest> {
  const exec = async (argv: string[]) => {
    const result = await container.commands.exec(argv, {
      environment: TRUSTED_PREPARE_ENVIRONMENT,
      signal: options.signal,
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `Guest preparation command failed (${argv[0]}, exit ${result.exitCode}).`
      );
    }
    return result.stdout;
  };
  if (
    isCliHarness(options.harness) &&
    options.guest !== undefined &&
    options.guest !== CLI_HARNESSES[options.harness]
  ) {
    throw new Error(
      `Built-in harness "${options.harness}" cannot be paired with a foreign guest descriptor.`
    );
  }
  const descriptor =
    options.guest ??
    (isCliHarness(options.harness)
      ? (CLI_HARNESSES[options.harness] as GuestDescriptor<unknown>)
      : undefined);
  if (descriptor === undefined) {
    throw new Error(
      `Guest harness "${options.harness}" requires a guest descriptor.`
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
    executable = await preparePrebakedGuest(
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
        ? `Pre-baked guest harness "${options.harness}" requires prebakedExecutable, executable, or artifact.`
        : `Guest harness "${options.harness}" requires an artifact builder for "${provisioning}" provisioning.`
    );
  } else {
    executable = await prepareArtifactGuest(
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
