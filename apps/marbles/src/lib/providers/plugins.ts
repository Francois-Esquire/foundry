import type { HarnessTurnDriver } from "@foundry/agents/harness";
import type {
  ModelKind,
  Provider,
  ProviderModelDefinition,
  TextGenerator,
} from "@foundry/models";
import type { Dialect } from "@foundry/prompts";
import type { Account } from "@foundry/usage";
import type { z } from "zod";
import type { SandboxDescriptor } from "~/lib/managers/cli-harnesses";
import {
  describeIssues,
  type ProviderEntryRecord,
} from "~/lib/providers/store";
import type { SandboxDriver } from "~/lib/sandbox";

export type ProviderScope = "machine" | "workspace";

export interface ProviderWorkspace {
  readonly dir: string;
  readonly id: string;
  readonly root: string;
}

export interface ProviderSetup<S> {
  readonly defaults?: Partial<Record<ModelKind, string>>;
  readonly env: Readonly<Record<string, string>>;
  readonly id: string;
  readonly models: readonly ProviderModelDefinition[];
  readonly scope: ProviderScope;
  readonly settings: S;
  readonly workspace?: ProviderWorkspace;
}

export interface LocalDriverInput {
  readonly agentId: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly explicitSkills?: boolean;
  readonly instructions: string;
  readonly modelId: string;
  readonly sessionId: string;
  readonly signal: AbortSignal;
}

export type LocalDriver = (
  input: LocalDriverInput
) => HarnessTurnDriver | Promise<HarnessTurnDriver>;

export interface Execution {
  readonly apiKey?: string;
  readonly assertAccount?: (
    modelId: string,
    context?: { readonly cwd?: string; readonly signal?: AbortSignal }
  ) => void | Promise<void>;
  readonly bin?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly harness: string;
  readonly ignoreHostSettings?: boolean;
  readonly localDriver?: LocalDriver;
  readonly sandbox?: SandboxDescriptor<unknown>;
  readonly sandboxDriver?: SandboxDriver;
}

export interface ProviderInstance {
  readonly dialect?: Dialect;
  readonly execution?: Execution;
  readonly provider: Provider;
  readonly textGenerator?: TextGenerator;
  readonly usage?: Account;
}

export interface ProviderPlugin<S = unknown> {
  readonly accountEnv?: readonly string[];
  readonly ambient?: true;
  readonly binding?: "workspace";
  catalog(settings: S): readonly ProviderModelDefinition[];
  create(setup: ProviderSetup<S>): ProviderInstance;
  detect?(context: {
    readonly env: Readonly<Record<string, string>>;
  }): S | null;
  diagnose?(context: {
    readonly env: Readonly<Record<string, string>>;
  }): string | undefined;
  readonly id: string;
  readonly label: string;
  list?(context: {
    readonly env: Readonly<Record<string, string>>;
    readonly settings: S;
    readonly signal: AbortSignal;
  }): Promise<readonly ProviderModelDefinition[]>;
  readonly secrets?: readonly string[];
  readonly settings: z.ZodType<S>;
  usesProcessEnvironment?(settings: S): boolean;
}

export interface ConfiguredProvider {
  readonly entry: ProviderEntryRecord;
  readonly implementation: ProviderPlugin;
}

type InstanceOptions<S> = S & {
  readonly id: string;
  readonly default?: boolean;
};

export interface ConfigurableProvider<S> extends ProviderPlugin<S> {
  configure(options: InstanceOptions<S>): ConfiguredProvider;
}

export function configurableProvider<S>(
  plugin: ProviderPlugin<S>,
  descriptors: PropertyDescriptorMap = {}
): ConfigurableProvider<S> {
  const configure = (options: InstanceOptions<S>): ConfiguredProvider => {
    const { id, default: preferred, ...settings } = options;
    const checked = plugin.settings.safeParse(settings);
    if (!checked.success) {
      throw new Error(
        `Invalid settings for "${plugin.id}": ${describeIssues(checked.error)}`
      );
    }
    return {
      entry: {
        enabled: true,
        id,
        plugin: plugin.id,
        ...(preferred === undefined ? {} : { default: preferred }),
        settings,
      },
      implementation: configured,
    };
  };
  const configured: ConfigurableProvider<S> = Object.create(
    Object.getPrototypeOf(plugin),
    {
      ...Object.getOwnPropertyDescriptors(plugin),
      ...descriptors,
      configure: { value: configure },
    }
  );
  return configured;
}
