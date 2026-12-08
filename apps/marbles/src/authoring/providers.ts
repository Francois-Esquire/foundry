import { trackCreatedDeclaration } from "~/authoring/runtime";
import { PROVIDER_DECLARATION } from "~/lib/definitions/handles";
import {
  configurableProvider,
  type ProviderPlugin,
} from "~/lib/providers/plugins";

export type {
  ConfigurableProvider,
  ConfiguredProvider,
  ProviderInstance,
  ProviderPlugin,
  ProviderSetup,
} from "~/lib/providers/plugins";

export function defineProvider<S>(provider: ProviderPlugin<S>) {
  if (
    typeof provider?.id !== "string" ||
    typeof provider.create !== "function"
  ) {
    throw new TypeError(
      "defineProvider: pass a provider, such as vercel from @foundry.sh/marbles/providers/vercel, or an object with an id, a label, settings, catalog() and create()"
    );
  }
  const tagged = configurableProvider(provider, {
    [PROVIDER_DECLARATION]: { value: provider },
  });
  const frozen = Object.freeze(tagged);
  trackCreatedDeclaration(frozen);
  return frozen;
}
