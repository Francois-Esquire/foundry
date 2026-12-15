import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensurePrivateDirectory,
  writePrivateFileAtomic,
} from "@foundry/lib/node/atomic-file";
import {
  type StructuredGenerationOptions,
  type StructuredGenerationResult,
  structuredFromText,
  type TextGenerationOptions,
  type TextGenerationResult,
  type TextGenerator,
} from "../../text-generator";
import { runCliOneShot } from "../harness/cli-one-shot";
import { resolveSafeProcessEnv } from "../harness/node-cli-process";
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

const definedEnv = (
  env: Readonly<Record<string, string | undefined>>,
  omit: readonly string[] = []
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !omit.includes(entry[0])
    )
  );

function subscriptionEnv(
  baseEnv: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  return definedEnv(baseEnv, ["CODEX_API_KEY", "OPENAI_API_KEY"]);
}

function prepareCodexExecEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  scratchDir: string,
  subscription?: boolean
): {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly ephemeralAuthStore: boolean;
} {
  if (subscription === true) {
    return { env: subscriptionEnv(baseEnv), ephemeralAuthStore: false };
  }
  const apiKey = selectedCodexApiKey(baseEnv);
  if (apiKey === undefined) {
    return { env: baseEnv, ephemeralAuthStore: false };
  }
  const isolatedHome = join(scratchDir, "codex-home");
  ensurePrivateDirectory(isolatedHome);
  writePrivateFileAtomic(
    isolatedHome,
    "config.toml",
    'cli_auth_credentials_store = "ephemeral"\n'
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
    const baseEnv = resolveSafeProcessEnv(config.env, [
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "OPENAI_BASE_URL",
      "OPENAI_ORG_ID",
      "OPENAI_PROJECT_ID",
      "CODEX_HOME",
    ]);
    const modelId = request.modelId ?? config.modelId;

    try {
      const { env, ephemeralAuthStore } = prepareCodexExecEnv(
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
      const fileText = await readFile(outputPath, "utf8").catch(() => "");
      return fileText.length > 0 ? fileText : result.stdout.trim();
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
    generateObject<OUTPUT>(
      request: StructuredGenerationOptions<OUTPUT>
    ): Promise<StructuredGenerationResult<OUTPUT>> {
      return structuredFromText(
        "Codex text generation",
        request,
        async (schema) => ({ text: await invoke(request, schema) })
      );
    },
  };
}
