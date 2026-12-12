import {
  ANTIGRAVITY_ACCEPTED_PROTOCOL_VERSIONS,
  type AntigravityAuthMethod,
  antigravityAcpArgv,
  antigravityThoughtLevelConfigOption,
  buildAntigravityEnvironment,
  buildAntigravitySessionMeta,
} from "../../drivers/antigravity";
import type { TextGenerator } from "../../text-generator";
import { createAcpTextGenerator } from "../acp/text-generator";
import type { CliSpawn } from "../harness/cli-process";
import { resolveAntigravityGeminiHome } from "./driver";

export interface AntigravityTextGeneratorOptions {
  readonly authMethodId?: AntigravityAuthMethod;
  readonly binPath?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly geminiHome?: string;
  readonly id?: string;
  readonly initializeTimeoutMs?: number;
  readonly modelId?: string;
  readonly postPromptSettleMs?: number;
  readonly spawn?: CliSpawn;
  readonly thoughtLevel?: string;
  readonly timeoutMs?: number;
}

export function createAntigravityTextGenerator(
  options: AntigravityTextGeneratorOptions = {}
): TextGenerator {
  const authMethodId = options.authMethodId ?? "oauth-personal";
  const geminiHome = resolveAntigravityGeminiHome(
    options.geminiHome,
    options.env
  );
  const thoughtOptions = antigravityThoughtLevelConfigOption(
    options.thoughtLevel
  );
  return createAcpTextGenerator({
    acceptedProtocolVersions: ANTIGRAVITY_ACCEPTED_PROTOCOL_VERSIONS,
    argv: antigravityAcpArgv(geminiHome),
    authenticateEagerly: true,
    authMethodId,
    ...(thoughtOptions.length > 0 ? { configOptions: thoughtOptions } : {}),
    env: buildAntigravityEnvironment(options.env ?? {}, {
      authMethodId,
      geminiHome,
    }),
    executable: options.binPath ?? "agy",
    id: options.id ?? "antigravity",
    ...(options.initializeTimeoutMs === undefined
      ? {}
      : { initializeTimeoutMs: options.initializeTimeoutMs }),
    ...(options.modelId === undefined ? {} : { modelId: options.modelId }),
    ...(options.postPromptSettleMs === undefined
      ? {}
      : { postPromptSettleMs: options.postPromptSettleMs }),
    sessionMeta: buildAntigravitySessionMeta,
    skipPromptInstructionsWhenMetaApplied: true,
    ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
  });
}
