import { DomainError, type ErrorDetails } from "@foundry/core/errors";

export class ModelError extends DomainError<ModelErrorCode> {}

type ModelErrorFactory<Code extends string, Params extends object> = ((
  params: Params
) => ModelError) & { readonly code: Code };

function defineModelError<Code extends string, Params extends object>(
  code: Code,
  message: (params: Params) => string
): ModelErrorFactory<Code, Params> {
  return Object.assign(
    (params: Params) =>
      new ModelError(code as ModelErrorCode, message(params), {
        details: { ...params } as ErrorDetails,
      }),
    { code }
  );
}

export const modelErrors = {
  CAPABILITY_UNSUPPORTED: defineModelError(
    "capability_unsupported",
    ({ capability, provider }: { capability: string; provider: string }) =>
      `Provider "${provider}" does not support ${capability}.`
  ),
  MODEL_KIND_MISMATCH: defineModelError(
    "model_kind_mismatch",
    ({
      actual,
      expected,
      model,
      provider,
    }: {
      actual: string;
      expected: string;
      model: string;
      provider: string;
    }) =>
      `Provider "${provider}" model "${model}" is kind "${actual}", expected "${expected}".`
  ),
  MODEL_NOT_FOUND: defineModelError(
    "model_not_found",
    ({
      model,
      searched,
      skipped,
    }: {
      model: string;
      searched: readonly string[];
      skipped?: string;
    }) =>
      `No configured provider lists "${model}" (searched: ${searched.join(", ") || "none"}${skipped ? `; skipped: ${skipped}` : ""}).`
  ),
  NO_MODEL_OF_KIND: defineModelError(
    "no_model_of_kind",
    ({ kind, provider }: { kind: string; provider: string }) =>
      `Provider "${provider}" has no ${kind} model registered.`
  ),
  PROVIDER_NOT_CONFIGURED: defineModelError(
    "provider_not_configured",
    ({ provider }: { provider: string }) =>
      `Provider "${provider}" is not configured here.`
  ),
  PROVIDER_UNAVAILABLE: defineModelError(
    "provider_unavailable",
    ({ kind, provider }: { kind: string; provider?: string }) =>
      provider === undefined
        ? `No available provider serves "${kind}".`
        : `Provider "${provider}" is unavailable.`
  ),
  ROUTE_STALE: defineModelError(
    "route_stale",
    ({ model, provider }: { model: string; provider: string }) =>
      `The route ${provider}/${model} left the provider set before it was opened.`
  ),
  SELECTION_AMBIGUOUS: defineModelError(
    "selection_ambiguous",
    ({ selection }: { selection: string }) =>
      `"${selection}" names a provider and model and also a model id; name it as { provider, model } instead.`
  ),
} as const;

export type ModelErrorCode =
  (typeof modelErrors)[keyof typeof modelErrors]["code"];

export const MODEL_ERROR_CODES: readonly ModelErrorCode[] = Object.values(
  modelErrors
).map((error) => error.code);
