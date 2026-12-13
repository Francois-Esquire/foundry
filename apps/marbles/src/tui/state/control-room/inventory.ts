import { useEffect, useState } from "react";
import { errorMessage } from "../../hooks/use-async-action";
import type { Navigation } from "./navigation";

export interface Resource {
  readonly description: string;
  readonly id: string;
  readonly kind: "Agent" | "Artifact" | "Sandbox" | "Session";
  readonly status: string;
  readonly title: string;
  readonly workspace: string;
}
export type InventoryKind = "agents" | "artifacts" | "infrastructure";
export type InventoryLoader = (
  kind: InventoryKind,
  signal: AbortSignal,
  searchOnly?: boolean
) => Promise<
  | readonly Resource[]
  | { readonly items: readonly Resource[]; readonly limited: true }
>;

interface Inventory {
  readonly items: readonly Resource[];
  readonly limited: boolean;
  readonly load: InventoryLoader;
  readonly refreshed: number;
  readonly revision: number;
  readonly searchOnly: boolean;
}

const FRESH_MS = 30_000;
function useResourceList(
  kind: InventoryKind,
  page: string | undefined,
  searching: boolean,
  load?: InventoryLoader
) {
  const [result, setResult] = useState<Inventory>();
  const [failure, setFailure] = useState<{
    load: InventoryLoader;
    message: string;
  }>();
  const error = failure?.load === load ? failure?.message : undefined;
  const [revision, setRevision] = useState(0);
  const current = load && result?.load === load ? result : undefined;
  const active = page === kind;
  const needed = active || searching;
  useEffect(() => {
    if (!(needed && load)) {
      return;
    }
    if (
      current &&
      current.revision === revision &&
      !(active && current.searchOnly && current.limited) &&
      Date.now() - current.refreshed < FRESH_MS
    ) {
      return;
    }

    const controller = new AbortController();
    load(kind, controller.signal, !active)
      .then((value) => {
        if (controller.signal.aborted) {
          return;
        }
        setFailure(undefined);
        setResult({
          items: "items" in value ? value.items : value,
          limited: "items" in value && value.limited,
          load,
          refreshed: Date.now(),
          revision,
          searchOnly: !active,
        });
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) {
          setFailure({ load, message: errorMessage(reason) });
          controller.abort();
        }
      });
    return () => controller.abort();
  }, [active, current, kind, load, needed, revision]);
  return {
    error,
    items: current?.items ?? [],
    limited: current?.limited,
    message: load
      ? (error ?? (current ? "No resources found." : "Loading resources…"))
      : "Inventory unavailable on this connection.",
    refresh: () => setRevision((previous) => previous + 1),
  };
}

export function useInventory(
  nav: Navigation | undefined,
  load?: InventoryLoader
) {
  const page = nav?.page;
  const searching = !nav?.menu?.scopes && Boolean(nav?.menu?.query.trim());
  const artifacts = useResourceList("artifacts", page, searching, load);
  const infrastructure = useResourceList(
    "infrastructure",
    page,
    searching,
    load
  );
  const agents = useResourceList("agents", page, searching, load);
  const resources = page === "artifacts" ? artifacts : infrastructure;
  const active = page === "agents" ? agents : resources;
  const unavailable = [
    artifacts.error && "Artifacts",
    infrastructure.error && "Infrastructure",
    agents.error && "Agents",
  ]
    .filter(Boolean)
    .join(", ");
  return {
    ...active,
    limited: searching && (artifacts.limited || infrastructure.limited),
    search: searching
      ? [...artifacts.items, ...infrastructure.items, ...agents.items]
      : [],
    unavailable: searching ? unavailable : "",
  };
}
