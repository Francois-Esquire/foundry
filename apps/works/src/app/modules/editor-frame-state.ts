import { useEffect, useState } from "react";
import {
  createEditorStateConnect,
  type EditorReportStatus,
  isEditorStateReady,
  isValidEditorOrigin,
  matchesEditorOrigin,
  parseEditorStateReport,
} from "~/shared/editor-state";

export type EditorFrameState = EditorReportStatus | "none" | "unknown";

export interface EditorFrameMount {
  readonly binding: string | null;
  readonly origin: string;
  readonly view: string;
}

interface ActiveConnection {
  readonly nonce: string;
  readonly port: MessagePort;
}

interface ReportedState {
  readonly frame: HTMLIFrameElement;
  readonly key: string;
  readonly value: EditorFrameState;
}

function closeConnection(connection: ActiveConnection | null): void {
  if (!connection) {
    return;
  }
  connection.port.onmessage = null;
  connection.port.close();
}

export function guardsEditorFrame(state: EditorFrameState): boolean {
  return state !== "clean" && state !== "none";
}

export function useEditorFrameState(
  frame: HTMLIFrameElement | null,
  mount: EditorFrameMount
): EditorFrameState {
  const { binding, origin, view } = mount;
  const validMount =
    frame !== null && isValidEditorOrigin(origin) && view.length > 0;
  const mountKey = validMount ? `${origin}\0${binding ?? ""}\0${view}` : null;
  const defaultState: EditorFrameState =
    validMount && binding !== null ? "unknown" : "none";

  const [reported, setReported] = useState<ReportedState | null>(null);

  useEffect(() => {
    if (!(frame && mountKey)) {
      return;
    }

    let disposed = false;
    let active: ActiveConnection | null = null;

    const updateState = (
      transform: (current: EditorFrameState) => EditorFrameState
    ) => {
      if (disposed) {
        return;
      }
      setReported((previous) => {
        const current =
          previous?.frame === frame && previous.key === mountKey
            ? previous.value
            : defaultState;
        const next = transform(current);
        if (
          previous?.frame === frame &&
          previous.key === mountKey &&
          next === current
        ) {
          return previous;
        }
        return { frame, key: mountKey, value: next };
      });
    };

    const connect = () => {
      const target = frame.contentWindow;
      closeConnection(active);
      active = null;
      updateState((current) => (current === "clean" ? "unknown" : current));
      if (!target) {
        return;
      }

      const channel = new MessageChannel();
      const connection: ActiveConnection = {
        nonce: crypto.randomUUID(),
        port: channel.port1,
      };
      active = connection;

      connection.port.onmessage = (event: MessageEvent) => {
        if (disposed || active !== connection) {
          return;
        }
        const report = parseEditorStateReport(event.data);
        if (
          report &&
          report.nonce === connection.nonce &&
          report.binding === binding &&
          report.view === view
        ) {
          updateState(() => report.status);
        }
      };

      const message = createEditorStateConnect({
        binding,
        nonce: connection.nonce,
        view,
      });

      try {
        target.postMessage(message, origin, [channel.port2]);
      } catch {
        closeConnection(connection);
        channel.port2.close();
        active = null;
      }
    };

    const handleReady = (event: MessageEvent) => {
      if (
        frame.contentWindow !== null &&
        event.source === frame.contentWindow &&
        matchesEditorOrigin(origin, event.origin) &&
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
      closeConnection(active);
      active = null;
    };
  }, [binding, defaultState, frame, mountKey, origin, view]);

  if (
    frame !== null &&
    mountKey !== null &&
    reported?.frame === frame &&
    reported.key === mountKey
  ) {
    return reported.value;
  }
  return defaultState;
}
