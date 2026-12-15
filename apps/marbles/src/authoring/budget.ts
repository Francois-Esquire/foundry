import {
  type BudgetAccount,
  type BudgetEndpoint,
  type BudgetHeaders,
  type BudgetReadFn,
  budgetAccount,
  type Identity,
} from "@foundry/usage";
import { trackCreatedDeclaration } from "~/authoring/runtime";
import { environmentSnapshot } from "~/host/environment";
import { BUDGET_DECLARATION } from "~/lib/definitions/handles";
import { ENV_NAME } from "~/lib/providers/store";
import { credential } from "~/providers/credential";

export interface BudgetEndpointConfig extends Omit<BudgetEndpoint, "headers"> {
  readonly apiKey?: string;
  readonly headers?:
    | BudgetHeaders
    | ((context: {
        readonly env: Readonly<Record<string, string>>;
      }) => BudgetHeaders | Promise<BudgetHeaders>);
}

export interface BudgetOptions {
  readonly cap?: number;
  readonly endpoint?: BudgetEndpointConfig;
  readonly identity?: Identity;
  readonly label?: string;
  readonly providers?: readonly string[] | "*";
  readonly read?: BudgetReadFn;
  readonly timeoutMs?: number;
}

export interface BudgetDeclaration extends BudgetAccount {
  materialize(env: Readonly<Record<string, string>>): BudgetAccount;
  readonly providers: readonly string[] | "*";
  readonly [BUDGET_DECLARATION]: true;
}

function normalizeProviders(
  providers: BudgetOptions["providers"]
): readonly string[] | "*" {
  if (providers === undefined) {
    return Object.freeze([]);
  }
  if (providers === "*") {
    return "*";
  }
  if (!Array.isArray(providers)) {
    throw new TypeError(
      'budget: "providers" must be an array of provider/harness names or "*"'
    );
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of providers) {
    if (typeof item !== "string" || item.trim() === "") {
      throw new TypeError(
        'budget: each entry in "providers" must be a non-empty string'
      );
    }
    const trimmed = item.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return Object.freeze(normalized);
}

function mergeHeaders(
  base: BudgetHeaders | undefined,
  apiKeyHeader?: string
): Headers {
  const headers = new Headers();
  if (base instanceof Headers) {
    for (const [key, value] of base.entries()) {
      headers.append(key, value);
    }
  } else if (Array.isArray(base)) {
    for (const [key, value] of base) {
      headers.append(key, value);
    }
  } else if (base !== undefined) {
    for (const [key, value] of Object.entries(base)) {
      headers.set(key, value);
    }
  }
  if (apiKeyHeader !== undefined && !headers.has("authorization")) {
    headers.set("authorization", apiKeyHeader);
  }
  return headers;
}

function resolveEndpoint(
  config: BudgetEndpointConfig,
  readEnv: () => Readonly<Record<string, string>>
): BudgetEndpoint {
  const { apiKey, headers, ...rest } = config;
  const resolveHeaders =
    apiKey === undefined && headers === undefined
      ? undefined
      : async (): Promise<Headers> => {
          const env = readEnv();
          const resolved =
            typeof headers === "function" ? await headers({ env }) : headers;
          const authHeader =
            apiKey === undefined
              ? undefined
              : `Bearer ${credential(env, apiKey)}`;
          return mergeHeaders(resolved, authHeader);
        };
  return {
    ...rest,
    ...(resolveHeaders === undefined ? {} : { headers: resolveHeaders }),
  };
}

export function isBudgetDeclaration(
  value: unknown
): value is BudgetDeclaration {
  return (
    typeof value === "object" &&
    value !== null &&
    BUDGET_DECLARATION in value &&
    (value as { [BUDGET_DECLARATION]?: unknown })[BUDGET_DECLARATION] === true
  );
}

export function budget(
  name: string,
  options: BudgetOptions
): BudgetDeclaration {
  if (typeof name !== "string" || name.trim() === "") {
    throw new TypeError("budget: name must be a non-empty string");
  }
  if (typeof options !== "object" || options === null) {
    throw new TypeError("budget: options must be an object");
  }
  if (
    options.endpoint?.apiKey !== undefined &&
    !ENV_NAME.test(options.endpoint.apiKey)
  ) {
    throw new TypeError(
      `budget "${name}": endpoint.apiKey must be an environment variable name (e.g. "LITELLM_API_KEY")`
    );
  }
  const trimmedName = name.trim();
  const providers = normalizeProviders(options.providers);
  const targets = providers === "*" ? ["*"] : providers;

  const buildAccount = (
    readEnv: () => Readonly<Record<string, string>>
  ): BudgetAccount =>
    budgetAccount({
      ...(options.cap === undefined ? {} : { cap: options.cap }),
      ...(options.endpoint === undefined
        ? {}
        : { endpoint: resolveEndpoint(options.endpoint, readEnv) }),
      ...(options.identity === undefined ? {} : { identity: options.identity }),
      ...(options.label === undefined ? {} : { label: options.label }),
      name: trimmedName,
      ...(options.read === undefined ? {} : { read: options.read }),
      targets,
      ...(options.timeoutMs === undefined
        ? {}
        : { timeoutMs: options.timeoutMs }),
    });

  const materialize = (env: Readonly<Record<string, string>>): BudgetAccount =>
    buildAccount(() => env);

  const standalone = buildAccount(() => environmentSnapshot());

  const declaration: BudgetDeclaration = {
    [BUDGET_DECLARATION]: true,
    billing: standalone.billing,
    bind: (account) => standalone.bind(account),
    history: (since, callOptions) => standalone.history(since, callOptions),
    limits: (callOptions) => standalone.limits(callOptions),
    materialize,
    name: trimmedName,
    providers,
    targets: standalone.targets,
  };
  const frozen = Object.freeze(declaration);
  trackCreatedDeclaration(frozen);
  return frozen;
}
