import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { sanitizeCodexOutputSchema } from "./driver";

const CODEX_ISOLATION_ARGS = [
  "--ephemeral",
  "--skip-git-repo-check",
  "-s",
  "read-only",
  "--config",
  "features.connectors=false",
  "--config",
  "features.plugins=false",
  "--config",
  "features.apps=false",
  "--config",
  "features.codex_hooks=false",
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
  readonly timeoutMs?: number;
}

function buildPrompt(request: TextGenerationOptions): string {
  return request.system
    ? `${request.system}\n\n${request.prompt}`
    : request.prompt;
}

async function readOutputMessage(
  outputPath: string,
  stdout: string
): Promise<string> {
  try {
    const fileText = await readFile(outputPath, "utf8");
    if (fileText.length > 0) {
      return fileText;
    }
  } catch {
    return stdout.trim();
  }
  return stdout.trim();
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
    const env = config.env ? environmentOverlay(config.env, "") : process.env;
    const modelId = request.modelId ?? config.modelId;

    try {
      if (schemaPath !== undefined) {
        await writeFile(
          schemaPath,
          JSON.stringify(sanitizeCodexOutputSchema(schema)),
          { encoding: "utf8", mode: 0o600 }
        );
      }
      const args = [
        "exec",
        ...CODEX_ISOLATION_ARGS,
        ...(modelId ? ["--model", modelId] : []),
        ...(schemaPath === undefined ? [] : ["--output-schema", schemaPath]),
        "--output-last-message",
        outputPath,
        "-",
      ];
      const result = await runCliOneShot({
        args,
        binPath,
        cwd,
        env,
        label: "Codex text generation",
        signal: request.signal,
        stdin: buildPrompt(request),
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
