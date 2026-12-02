import { useEffect, useRef, useState } from "react";
import type { ThreadContent, ThreadItem } from "~/components/blocks/thread";
import { type ThreadBlock, threadBlocks } from "~/lib/runs/thread";
import type { RunActions } from "../state/run-actions";

const NO_CONTENT: ThreadContent = new Map();
const SETTLE_MS = 1000;

interface Wanted {
  readonly call: string;
  readonly id: string;
  readonly session: string;
}

function settledTools(items: readonly ThreadItem[]): readonly Wanted[] {
  return items.flatMap((item) =>
    item.type === "thread-tool" &&
    item.status !== "running" &&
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
  const wanted = JSON.stringify(settledTools(items ?? []));
  useEffect(() => {
    found.current = new Map();
    setContent(NO_CONTENT);
    return () => {
      found.current = new Map();
    };
  }, [runId]);
  useEffect(() => {
    const known = found.current;
    const missing = (JSON.parse(wanted) as readonly Wanted[]).filter(
      (tool) => !known.has(tool.id)
    );
    if (!source || missing.length === 0) {
      return;
    }
    let current = true;
    const load = async () => {
      for (const [session, tools] of Map.groupBy(
        missing,
        (tool) => tool.session
      )) {
        const outputs = await source(
          session,
          tools.map((tool) => tool.call)
        );
        if (!current) {
          return;
        }
        for (const tool of tools) {
          if (Object.hasOwn(outputs, tool.call)) {
            known.set(tool.id, threadBlocks(outputs[tool.call]));
          }
        }
      }
      setContent(new Map(known));
    };
    const timer = setTimeout(() => {
      load().catch(() => undefined);
    }, SETTLE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [runId, wanted, live, source]);
  return content;
}
