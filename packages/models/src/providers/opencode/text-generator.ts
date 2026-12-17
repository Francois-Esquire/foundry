import type { TextGenerator } from "../../text-generator";
import { createAcpTextGenerator } from "../acp/text-generator";
import type { CliSpawn } from "../harness/cli-process";
import { encodeOpencodeModelId } from "./driver";
import { withOpencodePermissionConfig } from "./env";

const DEFAULT_TIMEOUT_MS = 120_000;

export interface OpencodeTextGeneratorOptions {
  readonly argv?: readonly string[];
  readonly binPath?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly id?: string;
  readonly initializeTimeoutMs?: number;
  readonly modelId?: string;
  readonly postPromptSettleMs?: number;
  readonly spawn?: CliSpawn;
  readonly timeoutMs?: number;
  readonly upstreamProvider?: string;
}

export function createOpencodeTextGenerator(
  options: OpencodeTextGeneratorOptions = {}
): TextGenerator {
  const { upstreamProvider } = options;
  const encodedModelId =
    options.modelId === undefined
      ? undefined
      : encodeOpencodeModelId(options.modelId, upstreamProvider);
  const inner = createAcpTextGenerator({
    argv: options.argv === undefined ? ["acp"] : [...options.argv],
    env: withOpencodePermissionConfig(options.env),
    executable: options.binPath ?? "opencode",
    id: options.id ?? "opencode",
    ...(options.initializeTimeoutMs === undefined
      ? {}
      : { initializeTimeoutMs: options.initializeTimeoutMs }),
    ...(encodedModelId ? { modelId: encodedModelId } : {}),
    ...(options.postPromptSettleMs === undefined
      ? {}
      : { postPromptSettleMs: options.postPromptSettleMs }),
    ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  if (upstreamProvider === undefined) {
    return inner;
  }
  const withEncodedModel = <T extends { readonly modelId?: string }>(
    request: T
  ): T => {
    if (request.modelId === undefined) {
      return request;
    }
    const encoded = encodeOpencodeModelId(request.modelId, upstreamProvider);
    return encoded ? { ...request, modelId: encoded } : request;
  };
  return {
    generate: (request) => inner.generate(withEncodedModel(request)),
    generateObject: (request) =>
      inner.generateObject(withEncodedModel(request)),
  };
}
