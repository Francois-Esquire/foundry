import { useEffect, useState } from "react";
import type { RunStreamView } from "~/components/blocks/run-stream";
import type { RunActions } from "../state/run-actions";
import {
  EMPTY_STREAM,
  type StreamState,
  streamStep,
  streamTail,
} from "../state/run-stream";

export function useRunStream(
  runId: string,
  stepId: string | undefined,
  source: RunActions["stream"] | undefined
): RunStreamView {
  const [state, setState] = useState<StreamState>(EMPTY_STREAM);
  const [live, setLive] = useState(false);
  useEffect(() => {
    setState(EMPTY_STREAM);
    const controller = new AbortController();
    const stream = source?.(runId, controller.signal);
    if (!stream) {
      setLive(false);
      return;
    }
    setLive(true);
    const reader = stream.getReader();
    const read = async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            return;
          }
          setState((previous) => streamStep(previous, value, stepId));
        }
      } finally {
        if (!controller.signal.aborted) {
          setLive(false);
        }
      }
    };
    read().catch(() => undefined);
    return () => {
      controller.abort();
      reader.cancel().catch(() => undefined);
    };
  }, [runId, stepId, source]);
  return {
    lines: streamTail(state.text),
    live,
    received: state.items.length > 0,
    ...(state.threaded ? { thread: state.items } : {}),
  };
}
