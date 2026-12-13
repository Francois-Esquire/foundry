import type { HarnessTurnDriver } from "@foundry/core/agents";
import type { Provider, TextGenerator } from "@foundry/models";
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
  return live.length > 0
    ? `reads the process environment, which holds another account in ${live.join(", ")} than the one supplied`
    : undefined;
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

function buildMemberDescriptor<T extends object>(
  target: T,
  key: PropertyKey,
  desc: PropertyDescriptor,
  enumerable: boolean,
  override?: () => unknown
): PropertyDescriptor {
  if (override !== undefined) {
    return "value" in desc
      ? { configurable: true, enumerable, value: override() }
      : { configurable: true, enumerable, get: override };
  }
  if (typeof desc.value === "function") {
    return {
      configurable: true,
      enumerable,
      value: desc.value.bind(target),
      writable: desc.writable,
    };
  }
  return {
    configurable: true,
    enumerable,
    ...("get" in desc || "value" in desc
      ? {
          get: () => {
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }
      : {}),
    ...(desc.set || desc.writable
      ? { set: (value: unknown) => Reflect.set(target, key, value, target) }
      : {}),
  };
}

function propertyOwners(
  target: object,
  proto: object | null
): readonly { readonly enumerable?: boolean; readonly obj: object }[] {
  const owners: { readonly enumerable?: boolean; readonly obj: object }[] = [
    { obj: target },
  ];
  for (
    let cur = proto;
    cur !== null && cur !== Object.prototype;
    cur = Object.getPrototypeOf(cur)
  ) {
    owners.push({ enumerable: false, obj: cur });
  }
  return owners;
}

export function overrideMembers<T extends object>(
  target: T,
  overrides: Partial<Record<keyof T, () => unknown>>
): T {
  const proto = Object.getPrototypeOf(target);
  const view = Object.create(proto) as T;
  const seen = new Set<PropertyKey>();
  for (const { enumerable: forcedEnumerable, obj } of propertyOwners(
    target,
    proto
  )) {
    for (const key of Reflect.ownKeys(obj)) {
      if ((obj !== target && key === "constructor") || seen.has(key)) {
        continue;
      }
      seen.add(key);
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (desc) {
        const override = Object.hasOwn(overrides, key)
          ? overrides[key as keyof T]
          : undefined;
        Object.defineProperty(
          view,
          key,
          buildMemberDescriptor(
            target,
            key,
            desc,
            forcedEnumerable ?? desc.enumerable === true,
            override
          )
        );
      }
    }
  }
  for (const key of Reflect.ownKeys(overrides)) {
    const override = overrides[key as keyof T];
    if (!seen.has(key) && override !== undefined) {
      Object.defineProperty(view, key, {
        configurable: true,
        enumerable: true,
        value: override(),
      });
    }
  }
  return view;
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
    ...(assertAccount
      ? {
          assertAccount: (modelId, options) => {
            admit();
            return assertAccount(modelId, options);
          },
        }
      : {}),
    ...(localDriver
      ? {
          localDriver: async (input) => {
            admit();
            const driver = await localDriver(input);
            const guardedRun: HarnessTurnDriver["run"] = (run) => {
              admit();
              return driver.run(run);
            };
            return overrideMembers(driver, { run: () => guardedRun });
          },
        }
      : {}),
  };
}

export function refusingWhenChanged(
  provider: Provider,
  patterns: readonly string[],
  env: Environment,
  liveEnv?: LiveEnvironment,
  fallbackTextGenerator?: TextGenerator
): Provider {
  const admit = environmentAdmitter(provider.id, patterns, env, liveEnv);
  const overrides: Partial<Record<keyof Provider, () => unknown>> = {};

  if ("languageModel" in provider) {
    overrides.languageModel = (): Provider["languageModel"] => {
      const raw = Reflect.get(provider, "languageModel", provider);
      if (typeof raw !== "function") {
        return undefined;
      }
      const bound = raw.bind(provider) as NonNullable<
        Provider["languageModel"]
      >;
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
  }

  if ("textGenerator" in provider || fallbackTextGenerator !== undefined) {
    overrides.textGenerator = (): Provider["textGenerator"] => {
      const raw =
        (Reflect.get(provider, "textGenerator", provider) as
          | Provider["textGenerator"]
          | undefined) ?? fallbackTextGenerator;
      return raw === undefined
        ? undefined
        : {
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
  }

  return overrideMembers(provider, overrides);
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
  return [...new Set([...Object.keys(env), ...Object.keys(current)])]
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
