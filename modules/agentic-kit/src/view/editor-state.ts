import { useEffect, useLayoutEffect, useState } from "react";
import { z } from "zod";

const connectionSchema = z.strictObject({
  binding: z.string().min(1).nullable(),
  nonce: z.string().min(1),
  type: z.literal("foundry.editor-state/connect"),
  version: z.literal(1),
  view: z.string().min(1),
});

const approvalsWaitingSchema = z.strictObject({
  capabilities: z.array(z.string().min(1).max(160)).max(64),
  type: z.literal("foundry.approvals/waiting"),
  version: z.literal(1),
});

type Connection = z.infer<typeof connectionSchema>;

export interface EditorStateOptions {
  readonly binding: () => string | null;
  readonly dirty: () => boolean;
  readonly onWaitingCapabilities?: (capabilities: readonly string[]) => void;
  readonly page?: Window;
}

export interface EditorStateHandle {
  readonly dispose: () => void;
  readonly report: () => void;
  readonly waitingCapabilities: () => readonly string[];
}

export interface UseEditorStateOptions {
  readonly binding?: string | null;
  readonly page?: Window;
}

function sameCapabilities(
  left: readonly string[],
  right: readonly string[]
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

export function editorState(options: EditorStateOptions): EditorStateHandle {
  const page = options.page ?? window;
  let active: { connection: Connection; port: MessagePort } | undefined;
  let reported: boolean | undefined;
  let waiting: readonly string[] = [];

  function setWaiting(next: readonly string[]): void {
    const unique = [...new Set(next)];
    if (sameCapabilities(waiting, unique)) {
      return;
    }
    waiting = unique;
    options.onWaitingCapabilities?.(waiting);
  }

  function disconnect(): void {
    if (active) {
      active.port.removeEventListener("message", onPortMessage);
      active.port.close();
      active = undefined;
    }
    reported = undefined;
    setWaiting([]);
  }

  function report(): void {
    if (!active) {
      return;
    }
    const current = options.dirty();
    if (reported === current) {
      return;
    }
    try {
      active.port.postMessage({
        ...active.connection,
        dirty: current,
        type: "foundry.editor-state/report",
      });
      reported = current;
    } catch {
      disconnect();
    }
  }

  function onPortMessage(event: MessageEvent<unknown>): void {
    const parsed = approvalsWaitingSchema.safeParse(event.data);
    if (!parsed.success) {
      return;
    }
    setWaiting(parsed.data.capabilities);
  }

  function onWindowMessage(event: MessageEvent<unknown>): void {
    if (event.source !== page.parent) {
      return;
    }
    const parsed = connectionSchema.safeParse(event.data);
    if (!parsed.success) {
      return;
    }
    if (event.ports.length !== 1 || parsed.data.binding !== options.binding()) {
      for (const port of event.ports) {
        port.close();
      }
      return;
    }
    const [port] = event.ports;
    if (!port) {
      return;
    }
    disconnect();
    active = { connection: parsed.data, port };
    port.addEventListener("message", onPortMessage);
    port.start?.();
    report();
  }

  function dispose(): void {
    page.removeEventListener("message", onWindowMessage);
    page.removeEventListener("pagehide", dispose);
    disconnect();
  }

  page.addEventListener("message", onWindowMessage);
  page.addEventListener("pagehide", dispose);
  page.parent.postMessage(
    { type: "foundry.editor-state/ready", version: 1 },
    "*"
  );

  return {
    dispose,
    report,
    waitingCapabilities: () => waiting,
  };
}

export function useEditorState(
  dirty: boolean,
  options: UseEditorStateOptions = {}
): { readonly waitingCapabilities: readonly string[] } {
  const [waitingCapabilities, setWaitingCapabilities] = useState<
    readonly string[]
  >([]);
  const [stateRef] = useState(() => ({
    binding: options.binding,
    dirty,
    handle: null as EditorStateHandle | null,
  }));

  stateRef.dirty = dirty;
  stateRef.binding = options.binding;

  useLayoutEffect(() => {
    stateRef.handle?.report();
  }, [dirty, stateRef]);

  useEffect(() => {
    const page = options.page ?? window;
    const handle = editorState({
      binding: () =>
        stateRef.binding === undefined
          ? new URL(page.location.href).searchParams.get("binding")
          : stateRef.binding,
      dirty: () => stateRef.dirty,
      onWaitingCapabilities: setWaitingCapabilities,
      page,
    });
    stateRef.handle = handle;
    handle.report();
    return () => {
      stateRef.handle = null;
      handle.dispose();
    };
  }, [options.page, stateRef]);

  useEffect(() => {
    if (!dirty) {
      return;
    }
    const page = options.page ?? window;
    const prevent = (event: BeforeUnloadEvent) => event.preventDefault();
    page.addEventListener("beforeunload", prevent);
    return () => page.removeEventListener("beforeunload", prevent);
  }, [dirty, options.page]);

  return { waitingCapabilities };
}
