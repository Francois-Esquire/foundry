import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asSchema } from "ai";
import type {
  StructuredGenerationOptions,
  StructuredGenerationResult,
  TextGenerationOptions,
  TextGenerationResult,
  TextGenerator,
} from "../../text-generator";
import { environmentOverlay } from "../environment-overlay";
import { runCliOneShot } from "../harness/cli-one-shot";
import { validateFlexibleSchema } from "../harness/tool-exec";
import { openCodexAppServer } from "./account";
import { sanitizeCodexOutputSchema } from "./driver";

const CODEX_ISOLATION_ARGS = [
  "--ephemeral",
  "--ignore-user-config",
  "--skip-git-repo-check",
  "-s",
  "read-only",
  "--config",
  "features.plugins=false",
  "--config",
  "features.apps=false",
  "--config",
  "features.hooks=false",
  "--config",
  "mcp_servers={}",
] as const;

export interface CodexTextGeneratorOptions {
  readonly binPath?: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly modelId?: string;
  readonly subscription?: boolean;
  readonly timeoutMs?: number;
}

function selectedCodexApiKey(
  env: Readonly<Record<string, string | undefined>>
): string | undefined {
  return env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim() || undefined;
}

async function verifyCodexSubscription(
  binPath: string,
  env: Readonly<Record<string, string>>,
  signal?: AbortSignal
): Promise<void> {
  const server = await openCodexAppServer({
    binPath,
    env,
    ...(signal === undefined ? {} : { signal }),
    subscription: true,
  });
  await server.close();
}

function definedEnv(
  env: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}
async function readOutputMessage(
  outputPath: string,
  stdout: string
): Promise<string> {
  const fileText = await readFile(outputPath, "utf8").catch(() => "");
  return fileText.length > 0 ? fileText : stdout.trim();
}

function subscriptionEnv(
  baseEnv: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (
      value !== undefined &&
      key !== "CODEX_API_KEY" &&
      key !== "OPENAI_API_KEY"
    ) {
      cleaned[key] = value;
    }
  }
  return {
    ...environmentOverlay(cleaned, ""),
    ...cleaned,
    CODEX_API_KEY: "",
    OPENAI_API_KEY: "",
  };
}

async function prepareCodexExecEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  scratchDir: string,
  subscription?: boolean
): Promise<{
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly ephemeralAuthStore: boolean;
}> {
  if (subscription === true) {
    return { env: subscriptionEnv(baseEnv), ephemeralAuthStore: false };
  }
  const apiKey = selectedCodexApiKey(baseEnv);
  if (apiKey === undefined) {
    return { env: baseEnv, ephemeralAuthStore: false };
  }
  const isolatedHome = join(scratchDir, "codex-home");
  await mkdir(isolatedHome, { mode: 0o700 });
  await writeFile(
    join(isolatedHome, "config.toml"),
    'cli_auth_credentials_store = "ephemeral"\n',
    { encoding: "utf8", mode: 0o600 }
  );
  return {
    env: {
      ...baseEnv,
      CODEX_API_KEY: apiKey,
      CODEX_HOME: isolatedHome,
    },
    ephemeralAuthStore: true,
  };
}

function buildCodexExecArgs(options: {
  readonly ephemeralAuthStore: boolean;
  readonly modelId?: string;
  readonly outputPath: string;
  readonly schemaPath?: string;
  readonly system?: string;
}): string[] {
  return [
    "exec",
    ...CODEX_ISOLATION_ARGS,
    ...(options.ephemeralAuthStore
      ? ["--config", 'cli_auth_credentials_store="ephemeral"']
      : []),
    ...(options.system === undefined
      ? []
      : [
          "--config",
          `developer_instructions=${JSON.stringify(options.system).replaceAll("\u007f", "\\u007F")}`,
        ]),
    ...(options.modelId ? ["--model", options.modelId] : []),
    ...(options.schemaPath === undefined
      ? []
      : ["--output-schema", options.schemaPath]),
    "--output-last-message",
    options.outputPath,
    "-",
  ];
}

export function createCodexTextGenerator(
  config: CodexTextGeneratorOptions = {}
): TextGenerator {
  const binPath = config.binPath ?? "codex";

  const invoke = async (
    request: TextGenerationOptions,
    schema?: unknown
  ): Promise<string> => {
    request.signal?.throwIfAborted();
    const scratchDir = await mkdtemp(join(tmpdir(), "foundry-codex-text-"));
    const outputPath = join(scratchDir, "output.txt");
    const schemaPath =
      schema === undefined ? undefined : join(scratchDir, "schema.json");
    const cwd = config.cwd ?? scratchDir;
    const baseEnv = config.env ?? process.env;
    const modelId = request.modelId ?? config.modelId;

    try {
      const { env, ephemeralAuthStore } = await prepareCodexExecEnv(
        baseEnv,
        scratchDir,
        config.subscription
      );
      if (config.subscription === true) {
        await verifyCodexSubscription(binPath, definedEnv(env), request.signal);
      }
      if (schemaPath !== undefined) {
        await writeFile(
          schemaPath,
          JSON.stringify(sanitizeCodexOutputSchema(schema)),
          { encoding: "utf8", mode: 0o600 }
        );
      }
      const args = buildCodexExecArgs({
        ephemeralAuthStore,
        modelId,
        outputPath,
        schemaPath,
        system: request.system,
      });
      const result = await runCliOneShot({
        args,
        binPath,
        cwd,
        env,
        label: "Codex text generation",
        signal: request.signal,
        stdin: request.prompt,
        timeoutMs: config.timeoutMs,
      });
      if (result.exitCode !== 0) {
        throw new Error(
          `Codex text generation failed with exit code ${String(result.exitCode ?? "unknown")}.`
        );
      }
      return await readOutputMessage(outputPath, result.stdout);
    } finally {
      await rm(scratchDir, { force: true, recursive: true }).catch(
        () => undefined
      );
    }
  };

  return {
    async generate(
      request: TextGenerationOptions
    ): Promise<TextGenerationResult> {
      const text = await invoke(request);
      return { text };
    },
    async generateObject<OUTPUT>(
      request: StructuredGenerationOptions<OUTPUT>
    ): Promise<StructuredGenerationResult<OUTPUT>> {
      const rawSchema = await asSchema(request.schema).jsonSchema;
      const text = await invoke(request, rawSchema);
      let parsed: unknown;
      let validJson = true;
      try {
        parsed = JSON.parse(text);
      } catch {
        validJson = false;
      }
      if (!validJson) {
        throw new Error(
          "Codex text generation returned invalid structured output."
        );
      }
      const output = await validateFlexibleSchema(
        request.schema,
        parsed,
        "Codex text generation returned invalid structured output."
      );
      return { output, text };
    },
  };
}
