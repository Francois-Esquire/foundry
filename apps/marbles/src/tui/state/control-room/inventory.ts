import { useEffect, useState } from "react";
import { errorMessage } from "../../hooks/use-async-action";
import type { Navigation } from "./navigation";

interface BaseInventoryItem {
  readonly description: string;
  readonly id: string;
  readonly status: string;
  readonly title: string;
  readonly workspace: string;
}

export type InventoryItem =
  | (BaseInventoryItem & {
      readonly kind: "Agent";
      readonly model?: string;
      readonly provider?: string;
    })
  | (BaseInventoryItem & {
      readonly artifactType?: string;
      readonly kind: "Artifact";
      readonly updatedAt?: number;
    })
  | (BaseInventoryItem & {
      readonly createdAt?: number;
      readonly kind: "Sandbox";
    })
  | (BaseInventoryItem & {
      readonly kind: "Session";
      readonly messageCount?: number;
      readonly sessionStatus?: string;
      readonly summarized?: boolean;
      readonly updatedAt?: number;
    });

export type InventoryKind = "agents" | "artifacts" | "infrastructure";

export interface InventoryLoadOptions {
  readonly searchOnly?: boolean;
}

export interface InventoryPage {
  readonly items: readonly InventoryItem[];
  readonly limited: boolean;
}

export type InventoryLoader = (
  kind: InventoryKind,
  signal: AbortSignal,
  options?: InventoryLoadOptions
) => Promise<InventoryPage>;

export interface InventoryState {
  readonly error?: string;
  readonly items: readonly InventoryItem[];
  readonly message: string;
  readonly pageLimited: boolean;
  readonly refresh: () => void;
  readonly search: readonly InventoryItem[];
  readonly searchLimited: boolean;
  readonly unavailable: string;
}

interface CachedInventory {
  readonly items: readonly InventoryItem[];
  readonly limited: boolean;
  readonly load: InventoryLoader;
  readonly refreshed: number;
  readonly revision: number;
  readonly searchOnly: boolean;
}

const FRESH_MS = 30_000;

function useResourceList(
  kind: InventoryKind,
  page: string,
  searching: boolean,
  load?: InventoryLoader
) {
  const [result, setResult] = useState<CachedInventory>();
  const [failure, setFailure] = useState<{
    readonly load: InventoryLoader;
    readonly message: string;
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
    load(kind, controller.signal, { searchOnly: !active })
      .then((value) => {
        if (controller.signal.aborted) {
          return;
        }
        setFailure(undefined);
        setResult({
          items: value.items,
          limited: value.limited,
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
    limited: current?.limited ?? false,
    message: load
      ? (error ?? (current ? "No resources found." : "Loading resources…"))
      : "Inventory unavailable on this connection.",
    refresh: () => setRevision((previous) => previous + 1),
  };
}

export function useInventory(
  nav: Navigation,
  load?: InventoryLoader
): InventoryState {
  const { page } = nav;
  const searching = !nav.menu?.scopes && Boolean(nav.menu?.query.trim());
  const artifacts = useResourceList("artifacts", page, searching, load);
  const infrastructure = useResourceList(
    "infrastructure",
    page,
    searching,
    load
  );
  const agents = useResourceList("agents", page, searching, load);
  const byKind = { agents, artifacts, infrastructure } as const;
  const active =
    page === "agents" || page === "artifacts" || page === "infrastructure"
      ? byKind[page]
      : infrastructure;
  const unavailable = [
    artifacts.error && "Artifacts",
    infrastructure.error && "Infrastructure",
    agents.error && "Agents",
  ]
    .filter(Boolean)
    .join(", ");
  return {
    error: active.error,
    items: active.items,
    message: active.message,
    pageLimited: active.limited,
    refresh: active.refresh,
    search: searching
      ? [...artifacts.items, ...infrastructure.items, ...agents.items]
      : [],
    searchLimited:
      searching &&
      (artifacts.limited || infrastructure.limited || agents.limited),
    unavailable: searching ? unavailable : "",
  };
}
