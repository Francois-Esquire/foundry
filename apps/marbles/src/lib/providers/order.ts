import type { Provider } from "@foundry/models";
import type { ProvidersFile } from "./store";

export type OrderedProviders = Pick<ProvidersFile, "providers" | "order">;

export function providerAliases(
  machine: OrderedProviders | undefined,
  workspace: OrderedProviders | undefined,
  fixed: readonly Provider[],
  plugins: Iterable<string>
): ReadonlyMap<string, string> {
  const order = effectiveOrder(machine, workspace);
  const configured = [workspace, machine].flatMap(
    (file) => file?.providers ?? []
  );
  const entries = configured.filter(
    (entry) => entry.enabled && order.includes(entry.id)
  );
  const aliases = new Map<string, string>();
  const fixedIds = new Set(fixed.map((provider) => provider.id));
  for (const { id } of configured) {
    aliases.set(id, id);
  }
  for (const { id, plugin } of entries) {
    if (!fixedIds.has(id)) {
      aliases.set(`${plugin}:${id}`, id);
    }
  }
  for (const family of new Set([
    ...plugins,
    ...configured.map((entry) => entry.plugin),
  ])) {
    if (fixedIds.has(family)) {
      continue;
    }
    const instances = entries.filter((entry) => entry.plugin === family);
    const preferred =
      instances.find((entry) => entry.default)?.id ??
      instances.find((entry) => entry.id === family)?.id ??
      order.find((id) => instances.some((entry) => entry.id === id));
    if (preferred) {
      aliases.set(family, preferred);
    } else if (
      configured.some((entry) => entry.id === family && entry.plugin !== family)
    ) {
      aliases.set(family, `${family}:${family}`);
    }
  }
  return aliases;
}

export function effectiveOrder(
  machine: OrderedProviders | undefined,
  workspace: OrderedProviders | undefined
): readonly string[] {
  const ids = [
    ...(workspace?.providers ?? []),
    ...(machine?.providers ?? []),
  ].map((entry) => entry.id);
  return [...new Set(workspace?.order ?? ids)];
}
