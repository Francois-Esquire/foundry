import type { LanguageModelV4 } from "@ai-sdk/provider";

export function deferredLanguageModel(
  provider: string,
  modelId: string,
  open: () => Promise<LanguageModelV4>
): LanguageModelV4 {
  let model: Promise<LanguageModelV4> | undefined;
  const load = (): Promise<LanguageModelV4> => {
    if (model === undefined) {
      const pending = Promise.resolve().then(open);
      model = pending;
      pending.catch(() => {
        if (model === pending) {
          model = undefined;
        }
      });
    }
    return model;
  };
  return {
    doGenerate: async (options) => (await load()).doGenerate(options),
    doStream: async (options) => (await load()).doStream(options),
    modelId,
    provider,
    specificationVersion: "v4",
    get supportedUrls() {
      return load().then((loaded) => loaded.supportedUrls);
    },
  };
}
