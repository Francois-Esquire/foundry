import type { TextGenerator } from "../../text-generator";
import { createAcpTextGenerator } from "../acp/text-generator";
import type { AcpClientInfo } from "../acp/types";
import type { CliSpawn } from "../harness/cli-process";
import {
  encodeHermesModelId,
  HERMES_DEFAULT_POST_PROMPT_SETTLE_MS,
  resolveHermesArgv,
} from "./driver";

export const HERMES_DEFAULT_TEXT_TIMEOUT_MS = 120_000;

export interface HermesTextGeneratorOptions {
  readonly argv?: readonly string[];
  readonly binPath?: string;
  readonly clientInfo?: AcpClientInfo;
  readonly env?: Readonly<Record<string, string>>;
  readonly id?: string;
  readonly initializeTimeoutMs?: number;
  readonly modelId?: string;
  readonly postPromptSettleMs?: number;
  readonly spawn?: CliSpawn;
  readonly timeoutMs?: number;
  readonly upstreamProvider?: string;
}

function stripYoloEnv(
  env: Readonly<Record<string, string>> | undefined
): Readonly<Record<string, string>> | undefined {
  if (env === undefined || !Object.hasOwn(env, "HERMES_YOLO_MODE")) {
    return env;
  }
  const { HERMES_YOLO_MODE: _removed, ...rest } = env;
  return rest;
}

export function createHermesTextGenerator(
  options: HermesTextGeneratorOptions = {}
): TextGenerator {
  const executable = options.binPath ?? "hermes-acp";
  const encodedModelId =
    options.modelId === undefined
      ? undefined
      : encodeHermesModelId(options.modelId, options.upstreamProvider);
  const env = stripYoloEnv(options.env);
  const base = createAcpTextGenerator({
    argv: resolveHermesArgv(executable, options.argv),
    ...(options.clientInfo === undefined
      ? {}
      : { clientInfo: options.clientInfo }),
    ...(env === undefined ? {} : { env }),
    executable,
    id: options.id ?? "hermes",
    ...(options.initializeTimeoutMs === undefined
      ? {}
      : { initializeTimeoutMs: options.initializeTimeoutMs }),
    ...(encodedModelId ? { modelId: encodedModelId } : {}),
    postPromptSettleMs:
      options.postPromptSettleMs ?? HERMES_DEFAULT_POST_PROMPT_SETTLE_MS,
    ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
    timeoutMs: options.timeoutMs ?? HERMES_DEFAULT_TEXT_TIMEOUT_MS,
  });

  const resolveRequestModel = (
    modelId: string | undefined
  ): string | undefined => {
    if (modelId === undefined) {
      return undefined;
    }
    const encoded = encodeHermesModelId(modelId, options.upstreamProvider);
    return encoded.length > 0 ? encoded : undefined;
  };

  return {
    generate(request) {
      const modelId = resolveRequestModel(request.modelId);
      return base.generate(
        modelId === undefined ? request : { ...request, modelId }
      );
    },
    generateObject(request) {
      const modelId = resolveRequestModel(request.modelId);
      return base.generateObject(
        modelId === undefined ? request : { ...request, modelId }
      );
    },
  };
}
