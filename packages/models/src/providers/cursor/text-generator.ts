import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCursorWorkerCodec,
  parseCursorTokenUsage,
  toCursorLanguageModelUsage,
} from "../../drivers/cursor";
import {
  type StructuredGenerationOptions,
  type StructuredGenerationResult,
  structuredFromText,
  type TextGenerationOptions,
  type TextGenerationResult,
  type TextGenerator,
} from "../../text-generator";
import type { CliProcess, CliSpawn } from "../harness/cli-process";
import { JsonRpcPeer } from "../harness/json-rpc";
import {
  awaitWithDeadline,
  createTimeoutAbort,
} from "../harness/node-cli-process";
import { nonEmpty, record } from "../harness/payload";
import { resolveBoundCursorBackendUrl, resolveCursorApiKey } from "./auth";
import { defaultCursorWorkerCommand, defaultCursorWorkerSpawn } from "./driver";

const DEFAULT_TEXT_GENERATION_TIMEOUT_MS = 180_000;
const PROCESS_EXIT_WAIT_MS = 2000;

export interface CursorTextGeneratorOptions {
  readonly apiKey?: string;
  readonly argv?: readonly string[];
  readonly credentialsPath?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly executable?: string;
  readonly modelId?: string;
  readonly sandboxEnabled?: boolean;
  readonly spawn?: CliSpawn;
  readonly timeoutMs?: number;
}

function parseTextGenerateResponse(
  response: Record<string, unknown>
): TextGenerationResult {
  if (response.status !== "finished") {
    throw new Error(
      response.status === "cancelled"
        ? "Cursor text generation was cancelled."
        : "Cursor text generation failed."
    );
  }
  const text = typeof response.result === "string" ? response.result : "";
  const parsedUsage = parseCursorTokenUsage(response.usage);
  return {
    text,
    ...(parsedUsage === undefined
      ? {}
      : { usage: toCursorLanguageModelUsage(parsedUsage) }),
  };
}

async function teardownWorkerProcess(
  child: CliProcess | undefined,
  peer: JsonRpcPeer | undefined
): Promise<void> {
  if (peer && !peer.closed) {
    await peer.request("close", {}, { timeoutMs: 1000 }).catch(() => undefined);
  }
  peer?.close(new Error("Cursor text generation completed."));
  if (child) {
    const killTask = Promise.resolve()
      .then(() => child.kill())
      .catch(() => undefined);
    await awaitWithDeadline(
      Promise.all([
        killTask,
        peer?.settled.catch(() => undefined),
        child.exited.catch(() => undefined),
      ]),
      PROCESS_EXIT_WAIT_MS
    );
  }
}

export function createCursorTextGenerator(
  config: CursorTextGeneratorOptions = {}
): TextGenerator {
  const spawnFn = config.spawn ?? defaultCursorWorkerSpawn();
  const timeoutMs = config.timeoutMs ?? DEFAULT_TEXT_GENERATION_TIMEOUT_MS;

  const resolveCommand = () => {
    const fallback =
      config.executable === undefined
        ? defaultCursorWorkerCommand()
        : undefined;
    return {
      argv: config.argv ?? fallback?.argv ?? [],
      executable: config.executable ?? fallback?.executable ?? process.execPath,
    };
  };

  const resolveRequestAuth = async (request: TextGenerationOptions) => {
    const modelId = nonEmpty(request.modelId) ?? nonEmpty(config.modelId);
    if (modelId === undefined) {
      throw new Error("Cursor text generation requires a model id.");
    }
    const explicitKey = nonEmpty(config.apiKey);
    const resolved =
      explicitKey === undefined
        ? await resolveCursorApiKey({
            ...(config.credentialsPath === undefined
              ? {}
              : { credentialsPath: config.credentialsPath }),
            ...(config.env === undefined ? {} : { env: config.env }),
          })
        : undefined;
    const apiKey = explicitKey ?? resolved?.apiKey;
    if (apiKey === undefined) {
      throw new Error(
        "Cursor text generation requires CURSOR_API_KEY or a stored Grok Build login."
      );
    }
    const backendUrl =
      resolved === undefined
        ? undefined
        : resolveBoundCursorBackendUrl(resolved, config.env);
    return {
      apiKey,
      ...(backendUrl === undefined ? {} : { backendUrl }),
      modelId,
    };
  };

  const invoke = async (
    request: TextGenerationOptions,
    schema?: unknown
  ): Promise<TextGenerationResult> => {
    request.signal?.throwIfAborted();
    const { apiKey, backendUrl, modelId } = await resolveRequestAuth(request);
    request.signal?.throwIfAborted();
    const { argv, executable } = resolveCommand();
    const { cleanup, controller } = createTimeoutAbort(
      request.signal,
      timeoutMs,
      "Cursor text generation timed out."
    );
    const spawnEnv: Record<string, string> = {
      ...(executable === process.execPath ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
      ...(config.env ?? {}),
      ...(backendUrl === undefined ? {} : { CURSOR_BACKEND_URL: backendUrl }),
    };
    let tempCwd: string | undefined;
    let tempStateRoot: string | undefined;
    let child: CliProcess | undefined;
    let peer: JsonRpcPeer | undefined;
    try {
      tempCwd = await mkdtemp(join(tmpdir(), "foundry-cursor-text-cwd-"));
      tempStateRoot = await mkdtemp(
        join(tmpdir(), "foundry-cursor-text-state-")
      );
      await Promise.all([chmod(tempCwd, 0o700), chmod(tempStateRoot, 0o700)]);
      controller.signal.throwIfAborted();
      const prompt =
        schema === undefined
          ? request.prompt
          : `${request.prompt}\n\nReturn only JSON matching this schema: ${JSON.stringify(schema)}`;
      child = await spawnFn([executable, ...argv], {
        cwd: tempCwd,
        env: spawnEnv,
        signal: controller.signal,
      });
      peer = new JsonRpcPeer(child, {
        codec: createCursorWorkerCodec(),
        invalidLineMessage:
          "Cursor text generation worker emitted invalid JSON-RPC 2.0 frame.",
        label: "Cursor text generation worker",
        signal: controller.signal,
      });
      const response = record(
        await peer.request(
          "textGenerate",
          {
            apiKey,
            cwd: tempCwd,
            model: { id: modelId },
            prompt,
            ...(config.sandboxEnabled === undefined
              ? {}
              : { sandboxEnabled: config.sandboxEnabled }),
            stateRoot: tempStateRoot,
            ...(request.system === undefined ? {} : { system: request.system }),
          },
          { timeoutMs }
        )
      );
      controller.signal.throwIfAborted();
      return parseTextGenerateResponse(response);
    } catch (error) {
      if (
        controller.signal.aborted &&
        controller.signal.reason instanceof Error
      ) {
        throw controller.signal.reason;
      }
      throw error;
    } finally {
      cleanup();
      await teardownWorkerProcess(child, peer);
      const cleanupPaths = [tempCwd, tempStateRoot].filter(
        (dir): dir is string => dir !== undefined
      );
      await Promise.all(
        cleanupPaths.map((dir) =>
          rm(dir, { force: true, recursive: true }).catch(() => undefined)
        )
      );
    }
  };

  return {
    generate(request: TextGenerationOptions): Promise<TextGenerationResult> {
      return invoke(request);
    },
    generateObject<OUTPUT>(
      request: StructuredGenerationOptions<OUTPUT>
    ): Promise<StructuredGenerationResult<OUTPUT>> {
      return structuredFromText(
        "Cursor text generation",
        request,
        (schema) => invoke(request, schema),
        { unwrapFence: true }
      );
    },
  };
}
