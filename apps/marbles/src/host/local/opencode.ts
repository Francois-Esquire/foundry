import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { nodeCliSpawn } from "@foundry/models/node";
import {
  buildOpencodeEnvironment,
  OPENCODE_STRIPPED_ACCOUNT_ENV_KEYS,
  type OpencodeUpstreamEnvKey,
  type OpencodeUpstreamProvider,
} from "@foundry/models/providers/opencode";
import { isolatedAccountDir } from "~/host/local/drivers";
import type { LocalDriver } from "~/lib/providers/plugins";
import { withoutVariables } from "~/providers/cli";

export type OpencodeAccount =
  | {
      readonly apiKey: string;
      readonly envKey: OpencodeUpstreamEnvKey;
      readonly kind: "apiKey";
      readonly upstreamProvider?: OpencodeUpstreamProvider;
    }
  | {
      readonly configDir: string;
      readonly dataDir: string;
      readonly kind: "profile";
      readonly upstreamProvider?: OpencodeUpstreamProvider;
    }
  | {
      readonly kind: "host";
      readonly upstreamProvider?: OpencodeUpstreamProvider;
    };

export function localOpencodeEnvironment(
  env: Readonly<Record<string, string>>,
  account: OpencodeAccount
): Record<string, string> {
  if (account.kind === "apiKey") {
    const stripped = withoutVariables(env, OPENCODE_STRIPPED_ACCOUNT_ENV_KEYS);
    const isolatedRoot = isolatedAccountDir(
      "opencode",
      `${account.envKey}:${account.apiKey}`,
      env
    );
    const dataDir = join(isolatedRoot, "data");
    const configDir = join(isolatedRoot, "config");
    const cacheDir = join(isolatedRoot, "cache");
    const stateDir = join(isolatedRoot, "state");
    mkdirSync(dataDir, { mode: 0o700, recursive: true });
    mkdirSync(configDir, { mode: 0o700, recursive: true });
    mkdirSync(cacheDir, { mode: 0o700, recursive: true });
    mkdirSync(stateDir, { mode: 0o700, recursive: true });
    return buildOpencodeEnvironment(
      { ...stripped, [account.envKey]: account.apiKey },
      {
        cacheDir,
        configDir,
        dataDir,
        disableProjectConfig: true,
        stateDir,
      }
    );
  }
  if (account.kind === "profile") {
    const stripped = withoutVariables(env, OPENCODE_STRIPPED_ACCOUNT_ENV_KEYS);
    return buildOpencodeEnvironment(stripped, {
      configDir: account.configDir,
      dataDir: account.dataDir,
    });
  }
  return withoutVariables(env, ["OPENCODE_PERMISSION"]);
}

export function createLocalOpencodeDriver(options: {
  readonly account: OpencodeAccount;
  readonly agent?: string;
  readonly binPath: string | null;
  readonly mcpTransport?: "http" | "stdio";
}): LocalDriver {
  return async (input) => {
    const { createOpencodeDriver } = await import(
      "@foundry/models/providers/opencode"
    );
    const opencodeEnv = localOpencodeEnvironment(input.env, options.account);
    return createOpencodeDriver({
      ...(options.agent === undefined ? {} : { agent: options.agent }),
      agentId: input.agentId,
      binPath: options.binPath ?? "opencode",
      cwd: input.cwd,
      env: opencodeEnv,
      instructions: input.instructions,
      mcpTransport: options.mcpTransport ?? "http",
      modelId: input.modelId,
      spawn: nodeCliSpawn(),
      ...(options.account.upstreamProvider === undefined
        ? {}
        : { upstreamProvider: options.account.upstreamProvider }),
    });
  };
}
