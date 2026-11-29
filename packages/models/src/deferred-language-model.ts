import type { LanguageModelV4 } from "@ai-sdk/provider";
import { createRetryableLazy } from "./lazy";

export function deferredLanguageModel(
  provider: string,
  modelId: string,
  open: () => Promise<LanguageModelV4>
): LanguageModelV4 {
  const load = createRetryableLazy(open);
  return {
    doGenerate: async (options) => (await load.get()).doGenerate(options),
    doStream: async (options) => (await load.get()).doStream(options),
    modelId,
    provider,
    specificationVersion: "v4",
    get supportedUrls() {
      return load.get().then((loaded) => loaded.supportedUrls);
    },
  };
}
