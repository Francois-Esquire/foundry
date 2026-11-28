import { createUsage, type Usage } from "@foundry/usage";
import { hostUsage } from "~/authoring/runtime";

export type MarblesUsage = Pick<
  Usage,
  "add" | "budget" | "has" | "list" | "query" | "queryAccount" | "share"
>;

const UNHOSTED_USAGE_KEY = Symbol.for("marbles.usage.unhosted.v1");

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

const facade: MarblesUsage = {
  add: (account) => activeUsage().add(account),
  budget: (name, options) => activeUsage().budget(name, options),
  has: (name) => activeUsage().has(name),
  list: () => activeUsage().list(),
  query: ((...args: Parameters<Usage["query"]>) =>
    (activeUsage().query as (...values: unknown[]) => unknown)(
      ...args
    )) as Usage["query"],
  queryAccount: (account, options) =>
    activeUsage().queryAccount(account, options),
  share: (name, span, options) => activeUsage().share(name, span, options),
};

export const usage: MarblesUsage = Object.freeze(facade);
