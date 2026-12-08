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
const MARBLES_USAGE_HINT =
  'Usage accounts come from enabled providers; run "marbles providers setup" (or "marbles providers") to configure them.';

function unhostedUsage(): Usage {
  const holder = globalThis as Record<symbol, Usage | undefined>;
  let instance = holder[UNHOSTED_USAGE_KEY];
  if (instance === undefined) {
    instance = createUsage();
    holder[UNHOSTED_USAGE_KEY] = instance;
  }
  return instance;
}

function activeUsage(): Usage {
  return hostUsage() ?? unhostedUsage();
}

function withUsageHint<T>(result: Promise<T>): Promise<T> {
  return result.catch((error: unknown) => {
    if (error instanceof UsageAccountNotFoundError) {
      throw new UsageAccountNotFoundError(
        error.account,
        error.registeredAccounts,
        {
          cause: error,
          message: `${error.message} ${MARBLES_USAGE_HINT}`,
        }
      );
    }
    throw error;
  });
}

const facade: MarblesUsage = {
  add: (account) => activeUsage().add(account),
  budget: (name, options) => withUsageHint(activeUsage().budget(name, options)),
  has: (name) => activeUsage().has(name),
  list: () => activeUsage().list(),
  query: ((...args: Parameters<Usage["query"]>) =>
    withUsageHint(
      (activeUsage().query as (...values: unknown[]) => Promise<unknown>)(
        ...args
      )
    )) as Usage["query"],
  share: (name, span, options) =>
    withUsageHint(activeUsage().share(name, span, options)),
};

export const usage: MarblesUsage = Object.freeze(facade);
