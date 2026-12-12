import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asSchema } from "ai";
import {
  createCursorWorkerCodec,
  parseCursorTokenUsage,
  toCursorLanguageModelUsage,
} from "../../drivers/cursor";
import type {
  StructuredGenerationOptions,
  StructuredGenerationResult,
  TextGenerationOptions,
  TextGenerationResult,
  TextGenerator,
} from "../../text-generator";
import type { CliProcess, CliSpawn } from "../harness/cli-process";
import { JsonRpcPeer } from "../harness/json-rpc";
import { nonEmpty, record } from "../harness/payload";
import { validateFlexibleSchema } from "../harness/tool-exec";
import { resolveBoundCursorBackendUrl, resolveCursorApiKey } from "./auth";
import { defaultCursorWorkerCommand, defaultCursorWorkerSpawn } from "./driver";

const DEFAULT_TEXT_GENERATION_TIMEOUT_MS = 180_000;
const PROCESS_EXIT_WAIT_MS = 2000;
const SINGLE_JSON_FENCE_PATTERN =
  /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i;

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

function unwrapJsonOutput(raw: string): string {
  const trimmed = raw.trim();
  const match = SINGLE_JSON_FENCE_PATTERN.exec(trimmed);
  return match?.[1] === undefined ? trimmed : match[1].trim();
}

async function awaitWithDeadline(
  task: Promise<unknown>,
  timeoutMs: number
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([
      task.then(
        () => undefined,
        () => undefined
      ),
      deadline,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function createRunTimeoutController(
  signal: AbortSignal | undefined,
  timeoutMs: number
): { readonly cleanup: () => void; readonly controller: AbortController } {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) {
    onAbort();
  }
  const timer =
    timeoutMs > 0 && Number.isFinite(timeoutMs)
      ? setTimeout(() => {
          controller.abort(new Error("Cursor text generation timed out."));
        }, timeoutMs)
      : undefined;
  return {
    cleanup: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", onAbort);
    },
    controller,
  };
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
    await Promise.resolve(child.kill()).catch(() => undefined);
    await awaitWithDeadline(
      Promise.all([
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

  const resolveCommand = (): {
    readonly argv: readonly string[];
    readonly executable: string;
  } => {
    if (config.executable !== undefined) {
      return {
        argv: config.argv ?? [],
        executable: config.executable,
      };
    }
    const fallback = defaultCursorWorkerCommand();
    return {
      argv: config.argv ?? fallback.argv,
      executable: fallback.executable,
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
    const { cleanup, controller } = createRunTimeoutController(
      request.signal,
      timeoutMs
    );
    const spawnEnv =
      backendUrl === undefined
        ? (config.env ?? {})
        : { ...(config.env ?? {}), CURSOR_BACKEND_URL: backendUrl };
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
    async generateObject<OUTPUT>(
      request: StructuredGenerationOptions<OUTPUT>
    ): Promise<StructuredGenerationResult<OUTPUT>> {
      const rawSchema = await asSchema(request.schema).jsonSchema;
      const { text, usage } = await invoke(request, rawSchema);
      let parsed: unknown;
      let validJson = true;
      try {
        parsed = JSON.parse(unwrapJsonOutput(text));
      } catch {
        validJson = false;
      }
      if (!validJson) {
        throw new Error(
          "Cursor text generation returned invalid structured output."
        );
      }
      const output = await validateFlexibleSchema(
        request.schema,
        parsed,
        "Cursor text generation returned invalid structured output."
      );
      return {
        output,
        text,
        ...(usage === undefined ? {} : { usage }),
      };
    },
  };
}
