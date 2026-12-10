import {
  createUsage,
  type Usage,
  UsageAccountNotFoundError,
} from "@foundry/usage";
import { hostUsage } from "~/authoring/runtime";

export type MarblesUsage = Pick<
  Usage,
  "add" | "budget" | "has" | "list" | "query" | "share"
>;

const UNHOSTED_USAGE_KEY = Symbol.for("marbles.usage.unhosted.v1");
const HOSTED_USAGE_HINT =
  'Usage accounts come from enabled providers; run "marbles providers setup --yes" (or "marbles providers") to configure them.';
const UNHOSTED_USAGE_HINT =
  "No Marbles host is active; register standalone usage accounts with usage.add(...) or run inside a Marbles workspace.";

function unhostedUsage(): Usage {
  const holder = globalThis as Record<symbol, Usage | undefined>;
  let instance = holder[UNHOSTED_USAGE_KEY];
  if (instance === undefined) {
    instance = createUsage();
    holder[UNHOSTED_USAGE_KEY] = instance;
  }
  return instance;
}

function resolveUsage(): { readonly hosted: boolean; readonly usage: Usage } {
  const hosted = hostUsage();
  if (hosted !== undefined) {
    return { hosted: true, usage: hosted };
  }
  return { hosted: false, usage: unhostedUsage() };
}

function withUsageHint<T>(result: Promise<T>, hosted: boolean): Promise<T> {
  return result.catch((error: unknown) => {
    if (error instanceof UsageAccountNotFoundError) {
      const hint = hosted ? HOSTED_USAGE_HINT : UNHOSTED_USAGE_HINT;
      throw new UsageAccountNotFoundError(
        error.account,
        error.registeredAccounts,
        {
          cause: error,
          message: `${error.message} ${hint}`,
        }
      );
    }
    throw error;
  });
}

const facade: MarblesUsage = {
  add: (account) => resolveUsage().usage.add(account),
  budget: (name, options) => {
    const resolved = resolveUsage();
    return withUsageHint(resolved.usage.budget(name, options), resolved.hosted);
  },
  has: (name) => resolveUsage().usage.has(name),
  list: () => resolveUsage().usage.list(),
  query: ((...args: Parameters<Usage["query"]>) => {
    const resolved = resolveUsage();
    return withUsageHint(
      (resolved.usage.query as (...values: unknown[]) => Promise<unknown>)(
        ...args
      ),
      resolved.hosted
    );
  }) as Usage["query"],
  share: (name, span, options) => {
    const resolved = resolveUsage();
    return withUsageHint(
      resolved.usage.share(name, span, options),
      resolved.hosted
    );
  },
};

export const usage: MarblesUsage = Object.freeze(facade);
