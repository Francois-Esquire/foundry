import { createUsage, type Usage } from "@foundry/usage";
import { hostUsage } from "~/authoring/runtime";

function activeUsage(): Usage {
  return hostUsage() ?? createUsage();
}

const facade: Usage = {
  add: (account) => activeUsage().add(account),
  budget: (name, options) => activeUsage().budget(name, options),
  has: (name) => activeUsage().has(name),
  initialize: () => activeUsage().initialize(),
  list: () => activeUsage().list(),
  query: ((...args: Parameters<Usage["query"]>) =>
    (activeUsage().query as (...values: unknown[]) => unknown)(
      ...args
    )) as Usage["query"],
  remove: (name) => activeUsage().remove(name),
  setAccounts: (accounts) => activeUsage().setAccounts(accounts),
  share: (name, span, options) => activeUsage().share(name, span, options),
  use: (provider) => activeUsage().use(provider),
};

export const usage: Usage = Object.freeze(facade);
