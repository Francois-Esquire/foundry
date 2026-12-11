import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileRecorded } from "@foundry/lib/node/spawn-record";
import type { Container } from "@foundry/sandbox";
import { z } from "zod";
import {
  CLI_HARNESSES,
  type CliHarness,
  type GuestArtifact,
  type GuestAuth,
  type GuestDescriptor,
  isCliHarness,
  isGuestArchitecture,
} from "~/lib/managers/cli-harnesses";

const execute = execFileRecorded;
const manifestSchema = z.object({
  dist: z.object({
    integrity: z.string().startsWith("sha512-"),
    tarball: z.url(),
  }),
});

export function guestArtifact(
  harness: CliHarness | Pick<GuestDescriptor<never>, "artifact">,
  architecture: string
): GuestArtifact {
  const machine = architecture.trim();
  if (!isGuestArchitecture(machine)) {
    throw new Error(`Unsupported guest architecture: ${machine}`);
  }
  const descriptor =
    typeof harness === "string" ? CLI_HARNESSES[harness] : harness;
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

async function fetchGuestArchive(
  artifact: GuestArtifact,
  signal: AbortSignal,
  releaseBaseURL?: string
): Promise<Uint8Array> {
  let url: string;
  let expected: string;
  let algorithm: "sha256" | "sha512";
  if (artifact.archive) {
    const source = new URL(artifact.archive.url);
    if (
      source.protocol !== "https:" ||
      !releaseBaseURL ||
      !source.href.startsWith(releaseBaseURL)
    ) {
      throw new Error(
        "CLI archive must come from its pinned official release."
      );
    }
    url = source.href;
    expected = artifact.archive.sha256;
    algorithm = "sha256";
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
  }
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`CLI archive fetch failed: HTTP ${response.status}`);
  }
  const archive = new Uint8Array(await response.arrayBuffer());
  const actual = createHash(algorithm)
    .update(archive)
    .digest(algorithm === "sha256" ? "hex" : "base64");
  if (actual !== expected) {
    throw new Error("CLI archive integrity check failed.");
  }
  return archive;
}

export interface PreparedGuest {
  readonly environment: Readonly<Record<string, string>>;
  readonly executable: string;
}

type GuestProvisioningMode = "auto" | "prebaked" | "upload";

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

const preparedHarnesses = new WeakMap<
  Container,
  WeakMap<GuestDescriptor<unknown>, Map<string, string>>
>();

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
  cached.set(cacheKey, executable);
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

export function prepareGuest<H extends CliHarness>(
  container: Container,
  options: PrepareBuiltinGuestOptions<H>
): Promise<PreparedGuest>;
export function prepareGuest<H extends string, Auth>(
  container: Container,
  options: PrepareCustomGuestOptions<H, Auth>
): Promise<PreparedGuest>;
export async function prepareGuest(
  container: Container,
  options:
    | PrepareBuiltinGuestOptions
    | PrepareCustomGuestOptions<string, unknown>
): Promise<PreparedGuest> {
  const exec = async (argv: string[]) => {
    const result = await container.commands.exec(argv, {
      signal: options.signal,
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `Guest preparation command failed (${argv[0]}, exit ${result.exitCode}).`
      );
    }
    return result.stdout;
  };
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
  assertValidStateDir(descriptor.stateDir);
  const state = `/var/lib/foundry/sessions/${createHash("sha256").update(options.sessionId).digest("hex")}`;
  const provisioning = options.provisioning ?? "auto";
  const cacheKey = `${options.harness}:${descriptor.expectedVersion}`;

  const prepared = (executable: string): PreparedGuest => ({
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
  });
  const existing =
    options.preinstalledExecutable ??
    preparedHarnesses.get(container)?.get(descriptor)?.get(cacheKey);
  if (existing !== undefined) {
    await exec(["mkdir", "-p", `${state}/${descriptor.stateDir}`]);
    return prepared(existing);
  }

  const artifact = guestArtifact(descriptor, await exec(["uname", "-m"]));
  await exec([
    "mkdir",
    "-p",
    "/opt/foundry/bin",
    `${state}/${descriptor.stateDir}`,
  ]);
  const exists = await container.commands.exec(
    ["sh", "-c", 'test -x "$1"', "check-cli", artifact.executable],
    { signal: options.signal }
  );
  const installed =
    exists.exitCode === 0
      ? await container.commands.exec([artifact.executable, "--version"], {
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
    { signal: options.signal }
  );
  if (
    installed.exitCode !== 0 ||
    !installed.stdout.includes(descriptor.expectedVersion) ||
    supportsPresent.exitCode !== 0
  ) {
    if (provisioning === "prebaked") {
      throw new Error(
        `Pre-baked guest CLI for "${options.harness}" is missing or does not match expected version ${descriptor.expectedVersion}.`
      );
    }
    const files = await (options.download ?? downloadGuestCli)(
      artifact,
      options.signal,
      descriptor.releaseBaseURL
    );
    await container.files.copyIn(files);
    for (const file of artifact.files) {
      await exec(["chmod", file.executable ? "755" : "644", file.path]);
    }
    if (
      !(await exec([artifact.executable, "--version"])).includes(
        descriptor.expectedVersion
      )
    ) {
      throw new Error(
        "Guest CLI version does not match the pinned host transport."
      );
    }
  }
  cachePreparedExecutable(container, descriptor, cacheKey, artifact.executable);
  return prepared(artifact.executable);
}
