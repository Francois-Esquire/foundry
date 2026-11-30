import { ModuleGatewayError } from "@foundry/modules/gateway";
import { z } from "zod";
import { denied } from "~/main/gateway/provider-kit";

export const AI_LIMITS = Object.freeze({
  defaultMaxSteps: 8,
  defaultMaxTokensPerRequest: 4096,
  defaultMaxTokensPerSession: 64_000,
  maxAllowedCapabilities: 32,
  maxAllowedModels: 16,
  maxPromptChars: 65_536,
  maxStepsCap: 32,
  maxSystemChars: 16_384,
  maxTokensPerRequestCap: 32_768,
  maxTokensPerSessionCap: 1_000_000,
});

interface AiModelRoute {
  readonly model: string;
  readonly provider: string;
}

export interface AiModelRouter {
  route(selection?: string): AiModelRoute;
}

export interface AiTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface AiCapabilityPolicy {
  readonly maxTokensPerRequest: number;
  readonly maxTokensPerSession: number;
  readonly models: readonly string[];
}

export interface AgentCapabilityPolicy extends AiCapabilityPolicy {
  readonly allowedCapabilities: readonly string[];
  readonly maxSteps: number;
}

const aiConstraintsSchema = z
  .strictObject({
    maxTokensPerRequest: z
      .number()
      .int()
      .positive()
      .max(AI_LIMITS.maxTokensPerRequestCap)
      .optional(),
    maxTokensPerSession: z
      .number()
      .int()
      .positive()
      .max(AI_LIMITS.maxTokensPerSessionCap)
      .optional(),
    models: z
      .array(z.string().trim().min(1).max(160))
      .min(1)
      .max(AI_LIMITS.maxAllowedModels)
      .optional(),
  })
  .optional();

const agentConstraintsSchema = z
  .strictObject({
    allowedCapabilities: z
      .array(z.string().trim().min(1).max(160))
      .max(AI_LIMITS.maxAllowedCapabilities)
      .optional(),
    maxSteps: z.number().int().min(1).max(AI_LIMITS.maxStepsCap).optional(),
    maxTokensPerRequest: z
      .number()
      .int()
      .positive()
      .max(AI_LIMITS.maxTokensPerRequestCap)
      .optional(),
    maxTokensPerSession: z
      .number()
      .int()
      .positive()
      .max(AI_LIMITS.maxTokensPerSessionCap)
      .optional(),
    models: z
      .array(z.string().trim().min(1).max(160))
      .min(1)
      .max(AI_LIMITS.maxAllowedModels)
      .optional(),
  })
  .optional();

export function parseAiPolicy(raw: unknown): AiCapabilityPolicy {
  const parsed = aiConstraintsSchema.parse(raw ?? undefined);
  return {
    maxTokensPerRequest:
      parsed?.maxTokensPerRequest ?? AI_LIMITS.defaultMaxTokensPerRequest,
    maxTokensPerSession:
      parsed?.maxTokensPerSession ?? AI_LIMITS.defaultMaxTokensPerSession,
    models: parsed?.models ? [...new Set(parsed.models)].sort() : [],
  };
}

export function parseAgentPolicy(raw: unknown): AgentCapabilityPolicy {
  const parsed = agentConstraintsSchema.parse(raw ?? undefined);
  return {
    allowedCapabilities: parsed?.allowedCapabilities
      ? [...new Set(parsed.allowedCapabilities)].sort()
      : [],
    maxSteps: parsed?.maxSteps ?? AI_LIMITS.defaultMaxSteps,
    maxTokensPerRequest:
      parsed?.maxTokensPerRequest ?? AI_LIMITS.defaultMaxTokensPerRequest,
    maxTokensPerSession:
      parsed?.maxTokensPerSession ?? AI_LIMITS.defaultMaxTokensPerSession,
    models: parsed?.models ? [...new Set(parsed.models)].sort() : [],
  };
}

function matchesAllowedModel(
  route: AiModelRoute,
  allowed: readonly string[]
): boolean {
  const qualified = `${route.provider}/${route.model}`;
  return allowed.includes(route.model) || allowed.includes(qualified);
}

function providerUnavailable(
  message: string,
  cause: unknown
): ModuleGatewayError {
  return new ModuleGatewayError("provider-failure", message, { cause });
}

export function resolveAllowedRoute(
  models: AiModelRouter,
  policy: Pick<AiCapabilityPolicy, "models">,
  requestedModel?: string
): AiModelRoute {
  if (policy.models.length > 0) {
    if (
      requestedModel !== undefined &&
      !policy.models.includes(requestedModel)
    ) {
      throw denied(
        `Model "${requestedModel}" is not in this Module's approved model allowlist`
      );
    }
    const selection = requestedModel ?? policy.models[0];
    let route: AiModelRoute;
    try {
      route = models.route(selection);
    } catch (error) {
      throw providerUnavailable(
        "No approved host model is configured. Add a Gateway or Vercel API key in Settings.",
        error
      );
    }
    if (!matchesAllowedModel(route, policy.models)) {
      throw denied(
        `Resolved model "${route.model}" is not in this Module's approved model allowlist`
      );
    }
    return route;
  }

  let defaultRoute: AiModelRoute;
  try {
    defaultRoute = models.route();
  } catch (error) {
    throw providerUnavailable(
      "No host model is configured. Add a Gateway or Vercel API key in Settings.",
      error
    );
  }
  if (
    requestedModel !== undefined &&
    requestedModel !== defaultRoute.model &&
    requestedModel !== `${defaultRoute.provider}/${defaultRoute.model}`
  ) {
    throw denied(
      `Model "${requestedModel}" requires an explicit model allowlist in the Module grant`
    );
  }
  return defaultRoute;
}

export function normalizeUsage(
  raw:
    | {
        readonly inputTokens?: number;
        readonly outputTokens?: number;
        readonly totalTokens?: number;
      }
    | undefined
): AiTokenUsage {
  const inputTokens = raw?.inputTokens ?? 0;
  const outputTokens = raw?.outputTokens ?? 0;
  const totalTokens = raw?.totalTokens ?? inputTokens + outputTokens;
  return { inputTokens, outputTokens, totalTokens };
}

export class ModuleTokenBudget {
  readonly #consumed = new Map<string, number>();

  #key(installationId: string, runtimeInstanceId: string): string {
    return `${installationId}:${runtimeInstanceId}`;
  }

  consumed(installationId: string, runtimeInstanceId: string): number {
    return (
      this.#consumed.get(this.#key(installationId, runtimeInstanceId)) ?? 0
    );
  }

  assertAvailable(
    installationId: string,
    runtimeInstanceId: string,
    maxTokensPerSession: number
  ): number {
    const used = this.consumed(installationId, runtimeInstanceId);
    const remaining = maxTokensPerSession - used;
    if (remaining <= 0) {
      throw new ModuleGatewayError(
        "capacity-exceeded",
        `Session token budget exhausted (${used}/${maxTokensPerSession} tokens)`
      );
    }
    return remaining;
  }

  record(
    installationId: string,
    runtimeInstanceId: string,
    usage: AiTokenUsage
  ): number {
    const key = this.#key(installationId, runtimeInstanceId);
    const next = (this.#consumed.get(key) ?? 0) + usage.totalTokens;
    this.#consumed.set(key, next);
    return next;
  }

  clearInstallation(installationId: string): void {
    const prefix = `${installationId}:`;
    for (const key of this.#consumed.keys()) {
      if (key.startsWith(prefix)) {
        this.#consumed.delete(key);
      }
    }
  }
}
