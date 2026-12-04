import { useEffect, useRef, useState } from "react";
import {
  createApprovalsWaitingNotice,
  createEditorStateConnect,
  isEditorStateReady,
  parseEditorStateReport,
} from "./editor-state";

export type EditorFrameState = "none" | "unknown" | "clean" | "dirty";

export interface EditorFrameMount {
  readonly binding: string | null;
  readonly origin: string;
  readonly view: string;
  readonly waitingCapabilities?: readonly string[];
}

const EMPTY_CAPABILITIES: readonly string[] = [];

interface ReportedState {
  readonly frame: HTMLIFrameElement;
  readonly value: EditorFrameState;
}

function closePort(port: MessagePort | null): void {
  if (!port) {
    return;
  }
  port.onmessage = null;
  port.close();
}

export function guardsEditorFrame(state: EditorFrameState): boolean {
  return state === "dirty" || state === "unknown";
}

export function useEditorFrameState(
  frame: HTMLIFrameElement | null,
  mount: EditorFrameMount
): EditorFrameState {
  const {
    binding,
    origin,
    view,
    waitingCapabilities = EMPTY_CAPABILITIES,
  } = mount;
  const activeMount = frame !== null && origin.length > 0 && view.length > 0;
  const defaultState: EditorFrameState =
    activeMount && binding !== null ? "unknown" : "none";

  const [reported, setReported] = useState<ReportedState | null>(null);
  const activePortRef = useRef<MessagePort | null>(null);
  const waitingCapabilitiesRef = useRef<readonly string[]>(waitingCapabilities);
  const lastPostedWaitingKeyRef = useRef<string>("");
  const waitingKey = waitingCapabilities.join("\0");

  useEffect(() => {
    waitingCapabilitiesRef.current = waitingCapabilities;
    const port = activePortRef.current;
    if (port === null || waitingKey === lastPostedWaitingKeyRef.current) {
      return;
    }
    lastPostedWaitingKeyRef.current = waitingKey;
    port.postMessage(createApprovalsWaitingNotice(waitingCapabilities));
  }, [waitingCapabilities, waitingKey]);

  useEffect(() => {
    if (!(frame && activeMount)) {
      return;
    }

    let disposed = false;
    let activePort: MessagePort | null = null;

    const updateState = (
      transform: (current: EditorFrameState) => EditorFrameState
    ) => {
      if (disposed) {
        return;
      }
      setReported((previous) => {
        const current =
          previous?.frame === frame ? previous.value : defaultState;
        const next = transform(current);
        if (previous?.frame === frame && next === current) {
          return previous;
        }
        return { frame, value: next };
      });
    };

    const connect = () => {
      const target = frame.contentWindow;
      closePort(activePort);
      activePort = null;
      activePortRef.current = null;
      updateState((current) => (current === "clean" ? "unknown" : current));
      if (!target) {
        return;
      }

      const channel = new MessageChannel();
      const port = channel.port1;
      activePort = port;
      activePortRef.current = port;

      port.onmessage = (event: MessageEvent) => {
        if (disposed || activePort !== port) {
          return;
        }
        const report = parseEditorStateReport(event.data);
        if (report) {
          updateState(() => (report.dirty ? "dirty" : "clean"));
        }
      };

      const message = createEditorStateConnect({
        binding,
        nonce: crypto.randomUUID(),
        view,
      });

      try {
        target.postMessage(message, origin, [channel.port2]);
      } catch {
        closePort(port);
        channel.port2.close();
        activePort = null;
        activePortRef.current = null;
        return;
      }

      const pendingWaiting = waitingCapabilitiesRef.current;
      const pendingKey = pendingWaiting.join("\0");
      lastPostedWaitingKeyRef.current = pendingKey;
      if (pendingWaiting.length > 0) {
        port.postMessage(createApprovalsWaitingNotice(pendingWaiting));
      }
    };

    const handleReady = (event: MessageEvent) => {
      if (
        frame.contentWindow !== null &&
        event.source === frame.contentWindow &&
        event.origin === origin &&
        isEditorStateReady(event.data)
      ) {
        updateState((current) =>
          current === "none" || current === "clean" ? "unknown" : current
        );
        connect();
      }
    };

    window.addEventListener("message", handleReady);
    frame.addEventListener("load", connect);

    return () => {
      disposed = true;
      window.removeEventListener("message", handleReady);
      frame.removeEventListener("load", connect);
      closePort(activePort);
      activePort = null;
      activePortRef.current = null;
      lastPostedWaitingKeyRef.current = "";
      setReported((previous) => (previous?.frame === frame ? null : previous));
    };
  }, [activeMount, binding, defaultState, frame, origin, view]);

  if (activeMount && reported?.frame === frame) {
    return reported.value;
  }
  return defaultState;
}
