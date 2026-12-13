import { useEffect, useRef, useState } from "react";
import type { ThreadContent, ThreadItem } from "~/components/blocks/thread";
import { type ThreadBlock, threadBlocks } from "~/lib/runs/thread";
import type { RunActions } from "../state/run-actions";

const NO_CONTENT: ThreadContent = new Map();
const SETTLE_MS = 1000;
const RETRY_MS = 2000;
const KEPT_TOOLS = 30;

interface Wanted {
  readonly call: string;
  readonly id: string;
  readonly session: string;
}

function settledTools(items: readonly ThreadItem[]): readonly Wanted[] {
  return items.flatMap((item) =>
    item.type === "thread-tool" &&
    item.status !== "running" &&
    item.status !== "denied" &&
    item.session !== undefined &&
    item.call !== undefined
      ? [{ call: item.call, id: item.id, session: item.session }]
      : []
  );
}

export function useThreadContent(
  runId: string,
  items: readonly ThreadItem[] | undefined,
  live: boolean,
  source: RunActions["toolOutputs"] | undefined
): ThreadContent {
  const [content, setContent] = useState(NO_CONTENT);
  const found = useRef(new Map<string, readonly ThreadBlock[]>());
  const wanted = JSON.stringify(settledTools(items ?? []).slice(-KEPT_TOOLS));
  useEffect(() => {
    found.current = new Map();
    setContent(NO_CONTENT);
    return () => {
      found.current = new Map();
    };
  }, [runId]);
  useEffect(() => {
    const known = found.current;
    const tools = JSON.parse(wanted) as readonly Wanted[];
    const shown = new Set(tools.map((tool) => tool.id));
    const hidden = [...known.keys()].filter((id) => !shown.has(id));
    for (const id of hidden) {
      known.delete(id);
    }
    if (hidden.length > 0) {
      setContent(new Map(known));
    }
    if (!source || tools.every((tool) => known.has(tool.id))) {
      return;
    }
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      for (const [session, missing] of Map.groupBy(
        tools.filter((tool) => !known.has(tool.id)),
        (tool) => tool.session
      )) {
        const outputs = await source(
          session,
          missing.map((tool) => tool.call)
        );
        if (!current) {
          return true;
        }
        for (const tool of missing) {
          if (Object.hasOwn(outputs, tool.call)) {
            known.set(tool.id, threadBlocks(outputs[tool.call]));
          }
        }
        setContent(new Map(known));
      }
      return tools.every((tool) => known.has(tool.id));
    };
    const attempt = async () => {
      const complete = await load().catch(() => false);
      if (current && live && !complete) {
        timer = setTimeout(attempt, RETRY_MS);
      }
    };
    timer = setTimeout(attempt, SETTLE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [runId, wanted, live, source]);
  return content;
}
