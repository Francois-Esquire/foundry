import { spawnSync } from "node:child_process";
import { accessSync, constants, type Stats, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type { TextGenerator } from "@foundry/models";
import {
  createHermesTextGenerator,
  hermesModels,
  hermesProvider,
} from "@foundry/models/providers/hermes";
import { meteredAccount } from "@foundry/usage";
import { z } from "zod";
import {
  createHermesGuestDescriptor,
  createHermesGuestDriver,
} from "~/host/guest/hermes";
import {
  createLocalHermesDriver,
  HERMES_STRIPPED_ACCOUNT_ENV_KEYS,
  type HermesUpstreamEnvKey,
  type HermesUpstreamProvider,
  localHermesEnvironment,
  resolveHermesUpstreamEnvKey,
  resolveHermesUpstreamProvider,
} from "~/host/local/hermes";
import { DEFAULT_PROVIDER } from "~/lib/definitions/handles";
import { configurableProvider } from "~/lib/providers/plugins";
import {
  BIN,
  type Bin,
  createCatalogTextGenerator,
  credentialReference,
  withoutVariables,
} from "~/providers/cli";
import { credential } from "~/providers/credential";

const HERMES_ACP_BIN_PATTERN = /(?:^|[\\/])hermes-acp(?:\.(?:exe|cmd|bat))?$/i;
const HERMES_AGENT_BANNER_PATTERN = /\bhermes agent\b/i;
const HERMES_ACP_SUBCOMMAND_PATTERN = /\bacp\b/;
const JAVASCRIPT_ENGINE_PATTERN = /\bjavascript\b/i;
const HERMES_PROBE_TIMEOUT_MS = 2000;
const HERMES_PROBE_CACHE_LIMIT = 64;
const HERMES_PROBE_ENV_KEYS = [
  "PATH",
  "LANG",
  "LC_ALL",
  "SYSTEMROOT",
  "SystemRoot",
  "PATHEXT",
] as const;

const hermesProbeCache = new Map<string, boolean>();

const SETTINGS = BIN.extend({
  apiKey: credentialReference.optional(),
  hermesHome: z
    .string()
    .refine(isAbsolute, "hermesHome must be absolute")
    .optional(),
  mcpTransport: z.enum(["http", "stdio"]).optional(),
  upstreamProvider: z
    .enum(["anthropic", "gemini", "openai", "openrouter", "xai"])
    .optional(),
}).refine(
  (settings) => !(settings.apiKey && settings.hermesHome),
  "Choose either apiKey or an existing Hermes home directory."
);

type HermesSettings = z.infer<typeof SETTINGS>;

function probeEnvironment(
  env: Readonly<Record<string, string>>
): Record<string, string> {
  const allowed: Record<string, string> = { HOME: tmpdir() };
  for (const key of HERMES_PROBE_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) {
      allowed[key] = value;
    }
  }
  return allowed;
}

function statExecutable(candidate: string): Stats | null {
  try {
    accessSync(candidate, constants.X_OK);
    const stat = statSync(candidate);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

function executableCandidates(
  name: string,
  pathEnv: string
): readonly { readonly path: string; readonly stat: Stats }[] {
  const results: { path: string; stat: Stats }[] = [];
  const seen = new Set<string>();
  for (const dir of pathEnv.split(delimiter)) {
    if (dir === "") {
      continue;
    }
    const candidate = resolve(join(dir, name));
    if (seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    const stat = statExecutable(candidate);
    if (stat !== null) {
      results.push({ path: candidate, stat });
    }
  }
  return results;
}

function isHermesAgentBinary(
  binPath: string,
  env: Readonly<Record<string, string>>,
  stat: Stats
): boolean {
  if (HERMES_ACP_BIN_PATTERN.test(binPath.trim())) {
    return true;
  }
  const cacheKey = `${binPath}\0${stat.mtimeMs}\0${stat.size}`;
  const cached = hermesProbeCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const probed = spawnSync(binPath, ["--help"], {
    cwd: tmpdir(),
    encoding: "utf8",
    env: probeEnvironment(env),
    stdio: ["ignore", "pipe", "pipe"],
    timeout: HERMES_PROBE_TIMEOUT_MS,
    windowsHide: true,
  });
  let valid = false;
  if (probed.error === undefined && probed.status === 0) {
    const output = `${probed.stdout ?? ""}\n${probed.stderr ?? ""}`;
    valid =
      HERMES_AGENT_BANNER_PATTERN.test(output) ||
      (HERMES_ACP_SUBCOMMAND_PATTERN.test(output) &&
        !JAVASCRIPT_ENGINE_PATTERN.test(output));
  }
  if (hermesProbeCache.size >= HERMES_PROBE_CACHE_LIMIT) {
    const oldest = hermesProbeCache.keys().next().value;
    if (oldest !== undefined) {
      hermesProbeCache.delete(oldest);
    }
  }
  hermesProbeCache.set(cacheKey, valid);
  return valid;
}

function resolveHermesBinary(
  settings: Bin,
  env: Readonly<Record<string, string>>
): string | null {
  if (settings.binPath) {
    return settings.binPath;
  }
  const pathEnv = env.PATH || "";
  const [standalone] = executableCandidates("hermes-acp", pathEnv);
  if (standalone !== undefined) {
    return standalone.path;
  }
  for (const candidate of executableCandidates("hermes", pathEnv)) {
    if (isHermesAgentBinary(candidate.path, env, candidate.stat)) {
      return candidate.path;
    }
  }
  return null;
}

function resolveHermesAccount(
  host: Readonly<Record<string, string>>,
  settings: HermesSettings
): {
  readonly apiKey?: string;
  readonly apiKeyEnvVar?: HermesUpstreamEnvKey;
  readonly env: Readonly<Record<string, string>>;
  readonly upstreamProvider?: HermesUpstreamProvider;
} {
  const upstreamProvider = resolveHermesUpstreamProvider({
    ...(settings.apiKey === undefined ? {} : { apiKeyRef: settings.apiKey }),
    ...(settings.upstreamProvider === undefined
      ? {}
      : { upstreamProvider: settings.upstreamProvider }),
  });
  if (settings.apiKey !== undefined) {
    const apiKey = credential(host, settings.apiKey);
    const apiKeyEnvVar = resolveHermesUpstreamEnvKey({
      apiKeyRef: settings.apiKey,
      ...(settings.upstreamProvider === undefined
        ? {}
        : { upstreamProvider: settings.upstreamProvider }),
    });
    const stripped = withoutVariables(host, HERMES_STRIPPED_ACCOUNT_ENV_KEYS);
    return {
      apiKey,
      apiKeyEnvVar,
      env: { ...stripped, [apiKeyEnvVar]: apiKey },
      ...(upstreamProvider === undefined ? {} : { upstreamProvider }),
    };
  }
  if (settings.hermesHome !== undefined) {
    const stripped = withoutVariables(host, HERMES_STRIPPED_ACCOUNT_ENV_KEYS);
    return {
      env: { ...stripped, HERMES_HOME: settings.hermesHome },
      ...(upstreamProvider === undefined ? {} : { upstreamProvider }),
    };
  }
  return {
    env: withoutVariables(host, ["HERMES_YOLO_MODE"]),
    ...(upstreamProvider === undefined ? {} : { upstreamProvider }),
  };
}

export const hermes = configurableProvider<HermesSettings>(
  {
    accountEnv: [...new Set(["HOME", ...HERMES_STRIPPED_ACCOUNT_ENV_KEYS])],
    catalog: () => [],
    create: ({ defaults, env: host, id, models, settings }) => {
      const path = resolveHermesBinary(settings, host);
      const account = resolveHermesAccount(host, settings);
      const resolveGenerator = (): TextGenerator => {
        const runtimeEnv = localHermesEnvironment(host, {
          ...(account.apiKey === undefined ? {} : { apiKey: account.apiKey }),
          ...(account.apiKeyEnvVar === undefined
            ? {}
            : { apiKeyEnvVar: account.apiKeyEnvVar }),
          ...(settings.hermesHome === undefined
            ? {}
            : { hermesHome: settings.hermesHome }),
        });
        return createHermesTextGenerator({
          ...(path === null ? {} : { binPath: path }),
          env: runtimeEnv,
          id,
          ...(account.upstreamProvider === undefined
            ? {}
            : { upstreamProvider: account.upstreamProvider }),
        });
      };
      const baseTextGenerator: TextGenerator = {
        generate: (request) => resolveGenerator().generate(request),
        generateObject: (request) => resolveGenerator().generateObject(request),
      };
      const textGenerator = createCatalogTextGenerator(
        baseTextGenerator,
        models,
        defaults?.text
      );
      const provider = Object.assign(
        hermesProvider({
          config: {
            available: path !== null && models.length > 0,
            ...(path === null ? {} : { binPath: path }),
            ...(account.upstreamProvider === undefined
              ? {}
              : { upstreamProvider: account.upstreamProvider }),
          },
          env: account.env,
          id,
          models: [...models],
          ...(defaults ? { defaults } : {}),
        }),
        { textGenerator }
      );
      return {
        execution: {
          ...(account.apiKey === undefined ? {} : { apiKey: account.apiKey }),
          ...(path === null ? {} : { bin: path }),
          driver: createHermesGuestDriver({
            ...(account.upstreamProvider === undefined
              ? {}
              : { upstreamProvider: account.upstreamProvider }),
          }),
          env: account.env,
          guest: createHermesGuestDescriptor({
            ...(account.apiKeyEnvVar === undefined
              ? {}
              : { envKey: account.apiKeyEnvVar }),
            ...(settings.hermesHome === undefined
              ? {}
              : { refuseAmbientEnv: true }),
            ...(account.upstreamProvider === undefined
              ? {}
              : { upstreamProvider: account.upstreamProvider }),
          }),
          harness: "hermes",
          localDriver: createLocalHermesDriver({
            ...(account.apiKey === undefined ? {} : { apiKey: account.apiKey }),
            ...(account.apiKeyEnvVar === undefined
              ? {}
              : { apiKeyEnvVar: account.apiKeyEnvVar }),
            binPath: path,
            ...(settings.hermesHome === undefined
              ? {}
              : { hermesHome: settings.hermesHome }),
            ...(settings.mcpTransport === undefined
              ? {}
              : { mcpTransport: settings.mcpTransport }),
            ...(account.upstreamProvider === undefined
              ? {}
              : { upstreamProvider: account.upstreamProvider }),
          }),
        },
        provider,
        textGenerator,
        ...(account.apiKey ? { usage: meteredAccount({ name: id }) } : {}),
      };
    },
    detect: ({ env }) => (resolveHermesBinary({}, env) === null ? null : {}),
    diagnose: ({ env }) =>
      resolveHermesBinary({}, env) === null
        ? "hermes-acp or Hermes Agent CLI not on PATH"
        : undefined,
    id: "hermes",
    label: "Hermes",
    list: async ({ env: host, settings, signal }) => {
      const binPath = resolveHermesBinary(settings, host);
      if (binPath === null) {
        return [];
      }
      const account = resolveHermesAccount(host, settings);
      const runtimeEnv = localHermesEnvironment(host, {
        ...(account.apiKey === undefined ? {} : { apiKey: account.apiKey }),
        ...(account.apiKeyEnvVar === undefined
          ? {}
          : { apiKeyEnvVar: account.apiKeyEnvVar }),
        ...(settings.hermesHome === undefined
          ? {}
          : { hermesHome: settings.hermesHome }),
      });
      return await hermesModels({ binPath, env: runtimeEnv, signal });
    },
    secrets: ["apiKey"],
    settings: SETTINGS,
    usesProcessEnvironment: (settings) => !settings.apiKey,
  },
  { [DEFAULT_PROVIDER]: { value: true } }
);

// biome-ignore lint/performance/noBarrelFile: Public provider subpath re-exports its model provider factory.
export { hermesProvider } from "@foundry/models/providers/hermes";
