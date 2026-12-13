import type { ModelKind, ProviderModelDefinition } from "../model-definition";
import type { Provider } from "../provider";
import { openCodexAppServer } from "./codex/account";
import { type CodexModelInfo, fromCodexListing } from "./codex/listing";
import { createCodexTextGenerator } from "./codex/text-generator";
import type { CliSpawn } from "./harness/cli-process";
import { record } from "./harness/payload";

export type {
  CodexDriverOptions,
  CodexSubscriptionTokens,
} from "./codex/driver";
// biome-ignore lint/performance/noBarrelFile: The provider subpath exposes its native driver and text generator.
export { createCodexDriver } from "./codex/driver";
export type { CodexTextGeneratorOptions } from "./codex/text-generator";
export { createCodexTextGenerator } from "./codex/text-generator";

export interface CodexProviderConfig {
  available?: boolean;
  binPath?: string;
  subscription?: boolean;
}

export interface CodexProviderOptions {
  config?: CodexProviderConfig;
  defaults?: Partial<Record<ModelKind, string>>;
  env: Readonly<Record<string, string>>;
  id?: string;
  models?: ProviderModelDefinition[];
}

const MAX_MODEL_PAGES = 50;
const GPT_FAMILY =
  /^gpt-([1-9]\d*(?:\.(?:0|[1-9]\d*))*)-(?!(?:fast|preview|alpha|beta|experimental|latest|snapshot)$)([a-z]+)$/;

interface ListedCodexModel extends CodexModelInfo {
  readonly hidden?: boolean;
  readonly model?: string;
}

export async function codexModels({
  binPath,
  env,
  signal,
  spawn,
  subscription,
}: {
  readonly binPath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly spawn?: CliSpawn;
  readonly subscription?: boolean;
}): Promise<readonly ProviderModelDefinition[]> {
  signal?.throwIfAborted();
  if (!(env.CODEX_HOME || env.HOME)) {
    throw new Error(
      "Codex discovery requires HOME or CODEX_HOME in the provider environment"
    );
  }
  let server: Awaited<ReturnType<typeof openCodexAppServer>> | undefined;
  try {
    server = await openCodexAppServer({
      apiKey: codexApiKey(env),
      binPath,
      env,
      ...(signal === undefined ? {} : { signal }),
      ...(spawn === undefined ? {} : { spawn }),
      ...(subscription === undefined ? {} : { subscription }),
    });
    const models = await fetchAllModels(server.connection, signal);
    const preferred = models.find((model) => model.isDefault && model.id)?.id;
    const rows = fromCodexListing(models).sort(
      (a, b) => Number(b.id === preferred) - Number(a.id === preferred)
    );
    return [...rows, ...codexFamilies(models, rows)];
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error("Codex app-server could not list models", { cause: error });
  } finally {
    await server?.close();
  }
}

async function fetchAllModels(
  connection: Awaited<ReturnType<typeof openCodexAppServer>>["connection"],
  signal?: AbortSignal
): Promise<ListedCodexModel[]> {
  const models: ListedCodexModel[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
    signal?.throwIfAborted();
    const response = record(
      await connection.request(
        "model/list",
        cursor === undefined ? {} : { cursor }
      )
    );
    const { data, nextCursor } = response;
    if (!Array.isArray(data)) {
      break;
    }
    for (const item of data) {
      if (typeof item === "object" && item !== null) {
        models.push(item as ListedCodexModel);
      }
    }
    if (typeof nextCursor !== "string" || nextCursor === "") {
      break;
    }
    cursor = nextCursor;
  }
  return models;
}

interface FamilyCandidate {
  readonly id: string;
  tied: boolean;
  readonly version: readonly bigint[];
}

function compareVersions(a: readonly bigint[], b: readonly bigint[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const left = a[index] ?? 0n;
    const right = b[index] ?? 0n;
    if (left !== right) {
      return left > right ? 1 : -1;
    }
  }
  return 0;
}

function codexFamilies(
  models: readonly ListedCodexModel[],
  rows: readonly ProviderModelDefinition[]
): ProviderModelDefinition[] {
  const offered = new Map(rows.map((row) => [row.id, row]));
  const latest = new Map<string, FamilyCandidate>();
  for (const { hidden, id, model } of models) {
    if (!offered.has(id) || hidden || (model !== undefined && model !== id)) {
      continue;
    }
    const [, versionText, family] = GPT_FAMILY.exec(id) ?? [];
    if (!(versionText && family) || offered.has(family)) {
      continue;
    }
    const version = versionText.split(".").map(BigInt);
    const kept = latest.get(family);
    const order =
      kept === undefined ? 1 : compareVersions(version, kept.version);
    if (order > 0) {
      latest.set(family, { id, tied: false, version });
    } else if (order === 0 && kept && kept.id !== id) {
      kept.tied = true;
    }
  }
  return [...latest].flatMap(([id, { id: target, tied }]) => {
    const row = offered.get(target);
    return row && !tied ? [{ ...row, id }] : [];
  });
}

export function codexProvider(options: CodexProviderOptions): Provider {
  const id = options.id ?? "codex";
  const config = options.config ?? {};
  const textGenerator = createCodexTextGenerator({
    ...(config.binPath ? { binPath: config.binPath } : {}),
    env: options.env,
    ...(config.subscription ? { subscription: true } : {}),
  });

  return {
    get available() {
      return config.available ?? false;
    },
    ...(options.defaults ? { defaults: options.defaults } : {}),
    id,
    models: options.models ?? [],
    textGenerator,
    turnLimit: "unsupported",
  };
}

export function codexApiKey(
  env?: Readonly<Record<string, string | undefined>>
) {
  return env?.OPENAI_API_KEY?.trim() || env?.CODEX_API_KEY?.trim();
}
