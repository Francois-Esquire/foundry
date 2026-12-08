import type { Models } from "@foundry/models";
import { servesKind } from "@foundry/models";
import type { TurnExecutorRef } from "~/lib/managers/cli-harnesses";
import { harnessOf } from "~/lib/managers/cli-harnesses";
import type { Execution } from "~/lib/providers/plugins";

export function selectExecutor(
  models: Models,
  executionOf?: (id: string) => Execution | null | undefined
): TurnExecutorRef {
  if (
    !models.providers.some(
      (candidate) => servesKind(candidate, "text") && candidate.available
    )
  ) {
    throw new Error(
      "No configured model provider is available. Enable a provider with a text model in Marbles settings."
    );
  }
  const route = models.resolve("text");
  return {
    harness: harnessOf(route.provider, executionOf?.(route.provider)),
    model: route.model,
    provider: route.provider,
  };
}
