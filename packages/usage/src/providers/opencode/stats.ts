import type { ChildProcess } from "node:child_process";

import {
  type Charge,
  type Consumption,
  type Quantities,
  quantities,
  type SessionConsumption,
} from "../../consumption";
import type { BillingModel } from "../../snapshot";
import { type Env, within } from "../machine";
import { collectStream, terminateProcess } from "../process";

export type SpawnOpencode = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Record<string, string>;
  }
) => ChildProcess;

export interface OpencodeBillingDetection {
  readonly billing: BillingModel;
  readonly reason: string;
}

const OPENCODE_API_KEY_ENV_VARS = [
  "OPENCODE_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GEMINI_API_KEY",
  "XAI_API_KEY",
] as const;

const METERED_REASON =
  "OpenCode is configured with an API key; quota limits are metered by the upstream provider.";
const SUBSCRIPTION_REASON =
  "OpenCode does not expose a programmatic API for subscription quota limits.";

const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_BYTES = 256 * 1024;
const MS_PER_DAY = 86_400_000;

export function detectOpencodeBilling(
  env: Env,
  options: { readonly auth?: "login" | "env" } = {}
): OpencodeBillingDetection {
  if (options.auth === "env") {
    return { billing: "metered", reason: METERED_REASON };
  }
  if (options.auth === "login") {
    return { billing: "allowance", reason: SUBSCRIPTION_REASON };
  }
  for (const key of OPENCODE_API_KEY_ENV_VARS) {
    if (env[key]?.trim()) {
      return { billing: "metered", reason: METERED_REASON };
    }
  }
  return { billing: "allowance", reason: SUBSCRIPTION_REASON };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function positiveNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function parseTokenQuantities(raw: unknown): Quantities {
  const tokens = asRecord(raw);
  const cache = asRecord(tokens.cache);
  return quantities({
    cachedInputTokens: positiveNumber(cache.read),
    cacheWriteTokens: positiveNumber(cache.write),
    inputTokens: positiveNumber(tokens.input),
    outputTokens: positiveNumber(tokens.output),
    reasoningTokens: positiveNumber(tokens.reasoning),
  });
}

function hasAnyQuantities(counts: Quantities): boolean {
  return Object.keys(counts).length > 0;
}

function reportedCharge(
  cost: unknown,
  basis: Charge["basis"]
): Charge | undefined {
  const amount = positiveNumber(cost);
  return amount > 0 ? { amount: { amount, unit: "usd" }, basis } : undefined;
}

function formatObjectModelId(
  model: Record<string, unknown>
): string | undefined {
  const id = typeof model.id === "string" ? model.id.trim() : "";
  if (!id) {
    return undefined;
  }
  const providerID =
    typeof model.providerID === "string" ? model.providerID.trim() : "";
  if (providerID && !id.startsWith(`${providerID}/`)) {
    return `${providerID}/${id}`;
  }
  return id;
}

function extractModelId(entry: Record<string, unknown>): string | undefined {
  if (typeof entry.model === "string" && entry.model.trim()) {
    return entry.model.trim();
  }
  if (
    typeof entry.model === "object" &&
    entry.model !== null &&
    !Array.isArray(entry.model)
  ) {
    return formatObjectModelId(entry.model as Record<string, unknown>);
  }
  if (typeof entry.id === "string" && entry.id.trim()) {
    return entry.id.trim();
  }
  return undefined;
}

function parseModelSessions(
  rawModels: unknown,
  basis: Charge["basis"]
): SessionConsumption[] {
  if (!Array.isArray(rawModels)) {
    return [];
  }
  const bySession: SessionConsumption[] = [];
  for (const item of rawModels) {
    const entry = asRecord(item);
    const modelId = extractModelId(entry);
    if (!modelId) {
      continue;
    }
    const counts = parseTokenQuantities(entry.tokens);
    if (!hasAnyQuantities(counts)) {
      continue;
    }
    const charge = reportedCharge(entry.cost, basis);
    bySession.push({
      ...(charge ? { charge } : {}),
      model: modelId,
      quantities: counts,
      session: `opencode:${modelId}`,
    });
  }
  return bySession;
}

export function decodeOpencodeStatsOutput(
  stdout: string,
  since: Date,
  options: { readonly basis?: Charge["basis"] } = {}
): Consumption | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const root = asRecord(parsed);
  const basis = options.basis ?? "reported";
  const total = parseTokenQuantities(root.tokens);
  const totalCharge = reportedCharge(root.cost, basis);
  const bySession = parseModelSessions(root.models, basis);

  if (!(hasAnyQuantities(total) || bySession.length > 0 || totalCharge)) {
    return {
      bySession: [],
      since,
      total: {},
    };
  }

  return {
    bySession,
    ...(totalCharge ? { charge: totalCharge } : {}),
    since,
    total,
  };
}

export async function readOpencodeStats(options: {
  readonly basis?: Charge["basis"];
  readonly binPath?: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly since: Date;
  readonly spawn: SpawnOpencode;
  readonly timeoutMs: number;
}): Promise<Consumption | undefined> {
  const {
    basis,
    binPath = "opencode",
    cwd,
    env,
    signal,
    since,
    spawn,
    timeoutMs,
  } = options;
  signal?.throwIfAborted();
  const days = Math.max(
    0,
    Math.ceil((Date.now() - since.getTime()) / MS_PER_DAY)
  );
  const args = [
    "stats",
    "--json",
    "--full",
    "--standalone",
    "--days",
    String(days),
  ];

  let child: ChildProcess;
  try {
    child = spawn(binPath, args, { cwd, env });
  } catch {
    return undefined;
  }

  let exited = false;
  const stdoutPromise = collectStream(child.stdout, MAX_STDOUT_BYTES);
  const stderrPromise = collectStream(child.stderr, MAX_STDERR_BYTES);
  const exitPromise = new Promise<number>((resolve) => {
    child.on("error", () => {
      exited = true;
      resolve(1);
    });
    child.on("exit", (code) => {
      exited = true;
      resolve(code ?? 1);
    });
  });

  const run = async (): Promise<Consumption | undefined> => {
    const [exitCode, stdout] = await Promise.all([
      exitPromise,
      stdoutPromise,
      stderrPromise,
    ]);
    if (exitCode !== 0) {
      return undefined;
    }
    return decodeOpencodeStatsOutput(stdout, since, { basis });
  };

  try {
    return await within(
      run(),
      timeoutMs,
      `OpenCode did not report stats within ${timeoutMs} ms.`,
      signal
    );
  } catch {
    signal?.throwIfAborted();
    return undefined;
  } finally {
    child.stdout?.destroy();
    child.stderr?.destroy();
    await terminateProcess(child, () => exited);
  }
}
