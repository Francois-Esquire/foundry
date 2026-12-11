import type { HarnessTurnDriver } from "@foundry/core/agents";
import type { Provider } from "@foundry/models";
import type {
  Execution,
  ProviderPlugin,
  ProviderScope,
} from "~/lib/providers/plugins";
import type { ProviderEntryRecord } from "~/lib/providers/store";
import { ConfigurationError } from "~/lib/providers/store";

type Environment = Readonly<Record<string, string>>;

export function accountPatterns(
  plugin: ProviderPlugin,
  settings: unknown
): readonly string[] {
  const named = (plugin.secrets ?? []).flatMap((key) => {
    const name = (settings as Record<string, unknown>)[key];
    return typeof name === "string" ? [name] : [];
  });
  return [...(plugin.accountEnv ?? []), ...named];
}

export function identityMaterial(instance: {
  readonly entry: ProviderEntryRecord;
  readonly env: Environment;
  readonly patterns: readonly string[];
  readonly scope: ProviderScope;
  readonly settings: unknown;
  readonly workspace: string | null;
}): unknown {
  const { entry, env, patterns, scope, settings, workspace } = instance;
  const account = Object.keys(env)
    .filter((name) => isAccountName(patterns, name))
    .sort()
    .map((name) => [name, env[name]]);
  return [
    scope,
    workspace,
    entry.plugin,
    entry.id,
    canonical(settings),
    account,
  ];
}

export type LiveEnvironment = () => Readonly<
  Record<string, string | undefined>
>;

export function ambientProblem(
  patterns: readonly string[],
  env: Environment,
  liveEnv?: LiveEnvironment
): string | undefined {
  const live = liveDifference(patterns, env, liveEnv);
  if (live.length > 0) {
    return `reads the process environment, which holds another account in ${live.join(", ")} than the one supplied`;
  }
  return undefined;
}

function environmentAdmitter(
  providerId: string,
  patterns: readonly string[],
  env: Environment,
  liveEnv?: LiveEnvironment
): () => void {
  return () => {
    const differing = liveDifference(patterns, env, liveEnv);
    if (differing.length > 0) {
      throw new ConfigurationError(
        "PROVIDER_ENVIRONMENT_CHANGED",
        `"${providerId}" reads the process environment, which changed in ${differing.join(", ")} after it was configured`
      );
    }
  };
}

function guardDriver(
  driver: HarnessTurnDriver,
  admit: () => void
): HarnessTurnDriver {
  const methods = new Map<PropertyKey, unknown>();
  const guardedRun: HarnessTurnDriver["run"] = (run) => {
    admit();
    return driver.run(run);
  };
  return new Proxy(Object.create(null) as HarnessTurnDriver, {
    get: (_, name) => {
      if (name === "run") {
        return guardedRun;
      }
      const value = Reflect.get(driver, name, driver);
      if (typeof value !== "function") {
        return value;
      }
      if (!methods.has(name)) {
        methods.set(name, value.bind(driver));
      }
      return methods.get(name);
    },
    getOwnPropertyDescriptor: (_, name) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(driver, name);
      if (!descriptor) {
        return;
      }
      if (name === "run") {
        return { ...descriptor, configurable: true, value: guardedRun };
      }
      return { ...descriptor, configurable: true };
    },
    getPrototypeOf: () => Reflect.getPrototypeOf(driver),
    has: (_, name) => Reflect.has(driver, name),
    ownKeys: () => Reflect.ownKeys(driver),
    set: (_, name, value) => Reflect.set(driver, name, value, driver),
  });
}

export function guardExecution(
  providerId: string,
  execution: Execution,
  patterns: readonly string[],
  env: Environment,
  liveEnv?: LiveEnvironment
): Execution {
  const admit = environmentAdmitter(providerId, patterns, env, liveEnv);
  const { assertAccount, localDriver } = execution;
  return {
    ...execution,
    ...(assertAccount === undefined
      ? {}
      : {
          assertAccount: (modelId, options) => {
            admit();
            return assertAccount(modelId, options);
          },
        }),
    ...(localDriver === undefined
      ? {}
      : {
          localDriver: async (input) => {
            admit();
            return guardDriver(await localDriver(input), admit);
          },
        }),
  };
}

export function refusingWhenChanged(
  provider: Provider,
  patterns: readonly string[],
  env: Environment,
  liveEnv?: LiveEnvironment
): Provider {
  const admit = environmentAdmitter(provider.id, patterns, env, liveEnv);
  const guardedLanguageModel = (): Provider["languageModel"] => {
    const raw = Reflect.get(provider, "languageModel", provider);
    if (typeof raw !== "function") {
      return undefined;
    }
    const bound = raw.bind(provider) as NonNullable<Provider["languageModel"]>;
    return (modelId, options) => {
      const model = bound(modelId, options);
      return {
        doGenerate: async (call) => {
          admit();
          return await model.doGenerate(call);
        },
        doStream: async (call) => {
          admit();
          return await model.doStream(call);
        },
        modelId: model.modelId,
        provider: model.provider,
        specificationVersion: model.specificationVersion,
        get supportedUrls() {
          return model.supportedUrls;
        },
      };
    };
  };
  const guardedTextGenerator = (): Provider["textGenerator"] => {
    const raw = Reflect.get(provider, "textGenerator", provider) as
      | Provider["textGenerator"]
      | undefined;
    if (raw === undefined) {
      return undefined;
    }
    return {
      generate: async (options) => {
        admit();
        return await raw.generate(options);
      },
      generateObject: async (options) => {
        admit();
        return await raw.generateObject(options);
      },
    };
  };
  const methods = new Map<PropertyKey, unknown>();
  return new Proxy(Object.create(null) as Provider, {
    get: (_, name) => {
      if (name === "languageModel") {
        return guardedLanguageModel();
      }
      if (name === "textGenerator") {
        return guardedTextGenerator();
      }
      const value = Reflect.get(provider, name, provider);
      if (typeof value !== "function") {
        return value;
      }
      if (!methods.has(name)) {
        methods.set(name, value.bind(provider));
      }
      return methods.get(name);
    },
    getOwnPropertyDescriptor: (_, name) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(provider, name);
      if (!descriptor) {
        return;
      }
      if (name === "languageModel" || name === "textGenerator") {
        const guarded =
          name === "languageModel"
            ? guardedLanguageModel
            : guardedTextGenerator;
        return "value" in descriptor
          ? { ...descriptor, configurable: true, value: guarded() }
          : { ...descriptor, configurable: true, get: guarded };
      }
      return { ...descriptor, configurable: true };
    },
    getPrototypeOf: () => Reflect.getPrototypeOf(provider),
    has: (_, name) => Reflect.has(provider, name),
    ownKeys: () => Reflect.ownKeys(provider),
    set: (_, name, value) => Reflect.set(provider, name, value, provider),
  });
}

function isAccountName(patterns: readonly string[], name: string): boolean {
  return patterns.some((pattern) =>
    pattern.endsWith("*")
      ? name.startsWith(pattern.slice(0, -1))
      : name === pattern
  );
}

function liveDifference(
  patterns: readonly string[],
  env: Environment,
  liveEnv?: LiveEnvironment
): string[] {
  if (liveEnv === undefined) {
    return [];
  }
  const current = liveEnv();
  const names = new Set([...Object.keys(env), ...Object.keys(current)]);
  return [...names]
    .filter(
      (name) => isAccountName(patterns, name) && current[name] !== env[name]
    )
    .sort();
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])])
    );
  }
  return value;
}
