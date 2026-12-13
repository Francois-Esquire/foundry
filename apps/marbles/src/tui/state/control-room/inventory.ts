import { useEffect, useState } from "react";
import { errorMessage } from "../../hooks/use-async-action";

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
  signal: AbortSignal
) => Promise<readonly Resource[]>;
interface Inventory {
  readonly error?: string;
  readonly items: readonly Resource[];
  readonly kind: InventoryKind;
}

function useResourceList(
  kind: InventoryKind | undefined,
  load?: InventoryLoader
) {
  const [result, setResult] = useState<Inventory>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    setResult(undefined);
    if (!(kind && load)) {
      return;
    }
    const controller = new AbortController();
    const update = (next: Inventory) => {
      if (!controller.signal.aborted) {
        setResult(next);
      }
    };
    load(kind, controller.signal)
      .then((items) => update({ items, kind }))
      .catch((error: unknown) =>
        update({ error: errorMessage(error), items: [], kind })
      );
    return () => controller.abort();
  }, [kind, load, revision]);
  const current = kind && result?.kind === kind ? result : undefined;
  return {
    items: current?.items ?? [],
    message: load
      ? (current?.error ??
        (current ? "No resources found." : "Loading resources…"))
      : "Inventory unavailable on this connection.",
    refresh: () => setRevision((previous) => previous + 1),
  };
}

export function useInventory(
  page: string | undefined,
  query: string | undefined,
  load?: InventoryLoader
) {
  const searching = Boolean(query?.trim());
  const artifacts = useResourceList(
    searching || page === "artifacts" ? "artifacts" : undefined,
    load
  );
  const infrastructure = useResourceList(
    searching || page === "infrastructure" ? "infrastructure" : undefined,
    load
  );
  const agents = useResourceList(
    searching || page === "agents" ? "agents" : undefined,
    load
  );
  const resources = page === "artifacts" ? artifacts : infrastructure;
  const active = page === "agents" ? agents : resources;
  return {
    ...active,
    search: [...artifacts.items, ...infrastructure.items, ...agents.items],
  };
}
