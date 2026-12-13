import { useCallback, useState } from "react";
import type { useFeed } from "../activity-feed/use-feed";
import {
  currentRun,
  docsRun,
  type Progress,
  previousRun,
} from "./docs-refresh";

export function useDocsRefresh(feed: ReturnType<typeof useFeed>) {
  const [progress, setProgress] = useState<Progress>({
    guidance: [],
    held: false,
    passed: false,
  });
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const permission = feed.items.find((item) => item.id === "publish");
  const current = docsRun(currentRun, progress, permission);
  const previous = docsRun(previousRun, progress);
  const approve = useCallback(() => {
    if (permission && !permission.response) {
      feed.props.onReply(permission, "Approve once");
    }
  }, [permission, feed.props.onReply]);
  const hold = useCallback(
    () => setProgress((p) => ({ ...p, held: true })),
    []
  );
  const pass = useCallback(() => {
    setEditing(false);
    setProgress((p) => ({ ...p, passed: true }));
  }, []);
  const send = useCallback(() => {
    const text = draft.trim();
    if (!text || progress.passed) {
      return;
    }
    setProgress((p) => ({
      ...p,
      guidance: [...p.guidance, { id: p.guidance.length, text }],
    }));
    setDraft("");
    setEditing(false);
  }, [draft, progress.passed]);
  return {
    approve,
    current,
    draft,
    editing,
    hold,
    pass,
    previous,
    send,
    setDraft,
    setEditing,
  };
}
export type DocsDemo = ReturnType<typeof useDocsRefresh>;
