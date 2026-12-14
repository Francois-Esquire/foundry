import type { DashboardSnapshot } from "./dashboard-model";

interface Owned {
  readonly workspace?: { readonly id: string };
}

export function workspaceScoped(
  snapshot: DashboardSnapshot,
  everywhere: boolean
): DashboardSnapshot {
  if (everywhere) {
    return snapshot;
  }
  const here = (item: Owned): boolean => !ownedElsewhere(item);
  const feed = snapshot.workspaceId
    ? snapshot.feed.filter(
        (entry) => entry.workspace.id === snapshot.workspaceId
      )
    : snapshot.feed;
  return {
    ...snapshot,
    feed,
    runs: snapshot.runs.filter(here),
    triggers: snapshot.triggers.filter(here),
  };
}

export function showsOthers(snapshot: DashboardSnapshot): boolean {
  return (
    snapshot.runs.some(ownedElsewhere) || snapshot.triggers.some(ownedElsewhere)
  );
}

export function ownedElsewhere(item: Owned): boolean {
  return item.workspace !== undefined;
}
