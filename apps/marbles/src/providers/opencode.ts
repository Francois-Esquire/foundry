import { isAbsolute } from "node:path";
import {
  OPENCODE_STRIPPED_ACCOUNT_ENV_KEYS,
  opencodeModels,
  opencodeProvider,
  resolveOpencodeUpstreamEnvKey,
  resolveOpencodeUpstreamProvider,
} from "@foundry/models/providers/opencode";
import { opencode as opencodeDialect } from "@foundry/prompts/providers/opencode";
import { createOpencode as createOpencodeUsage } from "@foundry/usage/providers/opencode";
import { z } from "zod";
import {
  createLocalOpencodeDriver,
  localOpencodeEnvironment,
  type OpencodeAccount,
} from "~/host/local/opencode";
import {
  createSandboxOpencodeDescriptor,
  createSandboxOpencodeDriver,
} from "~/host/sandbox/opencode";
import { DEFAULT_PROVIDER } from "~/lib/definitions/handles";
import { configurableProvider } from "~/lib/providers/plugins";
import { BIN, cli, credentialReference } from "~/providers/cli";
import { credential } from "~/providers/credential";

const SETTINGS = BIN.extend({
  agent: z.string().trim().min(1).optional(),
  apiKey: credentialReference.optional(),
  configDir: z
    .string()
    .refine(isAbsolute, "configDir must be absolute")
    .optional(),
  dataDir: z.string().refine(isAbsolute, "dataDir must be absolute").optional(),
  mcpTransport: z.enum(["http", "stdio"]).optional(),
  upstreamProvider: z
    .enum(["opencode", "anthropic", "google", "openai", "openrouter", "xai"])
    .optional(),
})
  .refine(
    (settings) =>
      !(settings.apiKey && (settings.configDir || settings.dataDir)),
    "Choose either apiKey or custom OpenCode configDir/dataDir."
  )
  .refine(
    (settings) => Boolean(settings.configDir) === Boolean(settings.dataDir),
    "Specify both configDir and dataDir together to isolate an alternate OpenCode profile."
  );

type OpencodeSettings = z.infer<typeof SETTINGS>;

function resolveOpencodeAccount(
  host: Readonly<Record<string, string>>,
  settings: OpencodeSettings
): OpencodeAccount {
  const upstreamProvider = resolveOpencodeUpstreamProvider({
    ...(settings.apiKey === undefined ? {} : { apiKeyRef: settings.apiKey }),
    ...(settings.upstreamProvider === undefined
      ? {}
      : { upstreamProvider: settings.upstreamProvider }),
  });
  if (settings.apiKey !== undefined) {
    return {
      apiKey: credential(host, settings.apiKey),
      envKey: resolveOpencodeUpstreamEnvKey({
        apiKeyRef: settings.apiKey,
        ...(settings.upstreamProvider === undefined
          ? {}
          : { upstreamProvider: settings.upstreamProvider }),
      }),
      kind: "apiKey",
      ...(upstreamProvider === undefined ? {} : { upstreamProvider }),
    };
  }
  if (settings.configDir !== undefined && settings.dataDir !== undefined) {
    return {
      configDir: settings.configDir,
      dataDir: settings.dataDir,
      kind: "profile",
      ...(upstreamProvider === undefined ? {} : { upstreamProvider }),
    };
  }
  return {
    kind: "host",
    ...(upstreamProvider === undefined ? {} : { upstreamProvider }),
  };
}

function buildOpencodeUsageAccount(options: {
  readonly account: OpencodeAccount;
  readonly id: string;
  readonly path: string | null;
  readonly runtimeEnv: Record<string, string>;
}) {
  const { account, id, path, runtimeEnv } = options;
  const usageProvider = createOpencodeUsage({
    ...(path === null ? {} : { binPath: path }),
    env: runtimeEnv,
  });
  const dataDir = runtimeEnv.XDG_DATA_HOME;
  const configDir = runtimeEnv.XDG_CONFIG_HOME;
  let auth: "env" | "login" | undefined;
  if (account.kind === "apiKey") {
    auth = "env";
  } else if (account.kind === "profile") {
    auth = "login";
  }
  return usageProvider({
    ...(auth === undefined ? {} : { auth }),
    ...(configDir ? { configDir } : {}),
    ...(dataDir ? { dataDir } : {}),
    env: runtimeEnv,
    name: id,
  });
}

function buildOpencodeExecution(options: {
  readonly account: OpencodeAccount;
  readonly path: string | null;
  readonly runtimeEnv: Record<string, string>;
  readonly settings: OpencodeSettings;
}) {
  const { account, path, runtimeEnv, settings } = options;
  return {
    ...(account.kind === "apiKey" ? { apiKey: account.apiKey } : {}),
    ...(path === null ? {} : { bin: path }),
    env: runtimeEnv,
    harness: "opencode",
    localDriver: createLocalOpencodeDriver({
      account,
      ...(settings.agent === undefined ? {} : { agent: settings.agent }),
      binPath: path,
      ...(settings.mcpTransport === undefined
        ? {}
        : { mcpTransport: settings.mcpTransport }),
    }),
    sandbox: createSandboxOpencodeDescriptor({
      ...(account.kind === "apiKey" ? { envKey: account.envKey } : {}),
      ...(account.kind === "profile" ? { refuseAmbientEnv: true } : {}),
      ...(account.upstreamProvider === undefined
        ? {}
        : { upstreamProvider: account.upstreamProvider }),
    }),
    sandboxDriver: createSandboxOpencodeDriver({
      ...(settings.agent === undefined ? {} : { agent: settings.agent }),
      ...(account.upstreamProvider === undefined
        ? {}
        : { upstreamProvider: account.upstreamProvider }),
    }),
  };
}

export const opencode = configurableProvider<OpencodeSettings>(
  {
    accountEnv: [...new Set(["HOME", ...OPENCODE_STRIPPED_ACCOUNT_ENV_KEYS])],
    catalog: () => [],
    create: ({ defaults, env: host, id, models, settings }) => {
      const path = cli("opencode", settings, host);
      const account = resolveOpencodeAccount(host, settings);
      const runtimeEnv = localOpencodeEnvironment(host, account);
      const provider = opencodeProvider({
        config: {
          available: path !== null && models.length > 0,
          ...(path === null ? {} : { binPath: path }),
          ...(account.upstreamProvider === undefined
            ? {}
            : { upstreamProvider: account.upstreamProvider }),
        },
        env: runtimeEnv,
        id,
        models: [...models],
        ...(defaults ? { defaults } : {}),
      });
      const usage = buildOpencodeUsageAccount({
        account,
        id,
        path,
        runtimeEnv,
      });
      return {
        dialect: opencodeDialect,
        execution: buildOpencodeExecution({
          account,
          path,
          runtimeEnv,
          settings,
        }),
        provider,
        ...(provider.textGenerator
          ? { textGenerator: provider.textGenerator }
          : {}),
        usage,
      };
    },
    detect: ({ env }) => (cli("opencode", {}, env) === null ? null : {}),
    diagnose: ({ env }) =>
      cli("opencode", {}, env) === null
        ? "opencode CLI not on PATH"
        : undefined,
    id: "opencode",
    label: "OpenCode",
    list: async ({ env: host, settings, signal }) => {
      const binPath = cli("opencode", settings, host);
      if (binPath === null) {
        return [];
      }
      const account = resolveOpencodeAccount(host, settings);
      const runtimeEnv = localOpencodeEnvironment(host, account);
      return await opencodeModels({ binPath, env: runtimeEnv, signal });
    },
    secrets: ["apiKey"],
    settings: SETTINGS,
    usesProcessEnvironment: (settings) => !settings.apiKey,
  },
  { [DEFAULT_PROVIDER]: { value: true } }
);

// biome-ignore lint/performance/noBarrelFile: Public provider subpath re-exports its model provider factory.
export { opencodeProvider } from "@foundry/models/providers/opencode";
