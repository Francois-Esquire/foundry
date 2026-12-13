import { useEffect, useRef, useState } from "react";
import type { DashboardSnapshot } from "~/model/dashboard";
import type { DashboardState } from "../dashboard-state";
import { feedKey } from "../feed-model";
import { isBrowsingRoom } from "./model";

function reading(state: DashboardState): boolean {
  const { room } = state;
  if (room.menu || state.drawer || state.help || !isBrowsingRoom(state)) {
    return false;
  }
  return room.page === "activity" || (room.page === "dashboard" && !room.side);
}

export type ActivityHistory = Map<string, Set<string>>;

export function useNewPosts(
  state: DashboardState,
  snapshot: DashboardSnapshot,
  global: boolean,
  history?: ActivityHistory,
  loading = false
): ReadonlySet<string> {
  const scope = global
    ? "global"
    : `workspace:${snapshot.workspaceId ?? snapshot.workspace}`;
  const visible = !loading && reading(state);
  const [local] = useState<ActivityHistory>(() => new Map());
  const last = history ?? local;
  const previous = useRef<string | undefined>(undefined);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (!visible) {
      previous.current = undefined;
      return;
    }
    const current = new Set(snapshot.feed.map(feedKey));
    if (previous.current !== scope) {
      const seen = last.get(scope);
      setFresh(
        new Set(seen ? [...current].filter((key) => !seen.has(key)) : [])
      );
    }
    last.set(scope, current);
    previous.current = scope;
  }, [last, scope, snapshot.feed, visible]);

  return fresh;
}
