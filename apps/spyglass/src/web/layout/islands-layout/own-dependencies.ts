import type {
  DependencyEdge,
  DependencyInventory,
} from "../../data/wire-types";
import { deriveFoundations } from "./foundations";

export interface OwnDependency {
  name: string;
  reliance: number;
  territoryId: string;
}

const DEFAULT_RELIANCE = {
  declared: 0.1,
  runtime: { base: 0.5, half: 4 },
  typeOnly: 0.3,
  unmeasured: 0.5,
};

function isRuntime(edge: DependencyEdge): boolean {
  return edge.kind === "dependencies" || edge.kind === "optionalDependencies";
}

function relianceOf(usage: DependencyEdge["usage"]): number {
  if (!usage) {
    return DEFAULT_RELIANCE.unmeasured;
  }
  const runtime = usage.runtimeFiles.length;
  if (runtime > 0) {
    const { base, half } = DEFAULT_RELIANCE.runtime;
    return base + ((1 - base) * runtime) / (runtime + half);
  }
  return usage.typeOnlyFiles.length > 0
    ? DEFAULT_RELIANCE.typeOnly
    : DEFAULT_RELIANCE.declared;
}

export function ownDependencies(
  inventory: DependencyInventory,
  territoryIds: readonly string[]
): OwnDependency[] {
  const { graph } = inventory;
  if (!graph) {
    return [];
  }
  const shared = new Set(
    deriveFoundations(inventory, territoryIds).map(({ name }) => name)
  );
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const workspaceNames = new Set([
    ...inventory.packages.map((pkg) => pkg.name),
    ...inventory.skipped.flatMap((pkg) => (pkg.name ? [pkg.name] : [])),
  ]);
  const territories = new Set(territoryIds);
  const found = new Map<string, OwnDependency>();
  for (const edge of graph.edges) {
    if (!(territories.has(edge.source) && isRuntime(edge))) {
      continue;
    }
    const node =
      edge.resolution === "resolved" && edge.target
        ? nodes.get(edge.target)
        : undefined;
    const workspace =
      node?.kind === "workspace" ||
      (!node &&
        (workspaceNames.has(edge.name) || edge.range.startsWith("workspace:")));
    const name = node?.name ?? edge.name;
    if (workspace || shared.has(name)) {
      continue;
    }
    const key = JSON.stringify([edge.source, name]);
    const reliance = relianceOf(edge.usage);
    const previous = found.get(key);
    if (!previous || reliance > previous.reliance) {
      found.set(key, { name, reliance, territoryId: edge.source });
    }
  }
  return [...found.values()].sort(
    (a, b) =>
      a.territoryId.localeCompare(b.territoryId) ||
      b.reliance - a.reliance ||
      a.name.localeCompare(b.name)
  );
}
