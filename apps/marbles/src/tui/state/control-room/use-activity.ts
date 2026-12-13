import { useEffect, useRef, useState } from "react";
import type { DashboardSnapshot } from "~/model/dashboard";
import type { DashboardState } from "../dashboard-state";
import { feedKey } from "../feed-model";

function reading(state: DashboardState) {
  const { room } = state;
  if (
    !room ||
    room.menu ||
    state.drawer ||
    state.help ||
    state.inspecting ||
    state.view !== "overview" ||
    state.breakdown
  ) {
    return false;
  }
  return room.page === "activity" || (room.page === "dashboard" && !room.side);
}
export function useNewPosts(
  state: DashboardState,
  snapshot: DashboardSnapshot,
  global: boolean
) {
  const scope = global
    ? "global"
    : (snapshot.workspaceId ?? snapshot.workspace);
  const visible = reading(state);
  const last = useRef(new Map<string, Set<string>>());
  const previous = useRef<string | undefined>(undefined);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (!visible) {
      previous.current = undefined;
      return;
    }
    const current = new Set(
      snapshot.feed
        .filter(
          (post) =>
            global ||
            !snapshot.workspaceId ||
            post.workspace.id === snapshot.workspaceId
        )
        .map(feedKey)
    );
    if (previous.current !== scope) {
      const seen = last.current.get(scope);
      setFresh(
        new Set(seen ? [...current].filter((key) => !seen.has(key)) : [])
      );
    }
    last.current.set(scope, current);
    previous.current = scope;
  }, [global, scope, snapshot.feed, snapshot.workspaceId, visible]);
  return fresh;
}
