import { useEffect, useLayoutEffect, useState } from "react";
import { z } from "zod";

const connectionSchema = z.strictObject({
  binding: z.string().min(1).nullable(),
  nonce: z.uuid(),
  type: z.literal("foundry.editor-state/connect"),
  version: z.literal(1),
  view: z.literal("editor"),
});

const approvalsWaitingSchema = z.strictObject({
  capabilities: z.array(z.string().min(1).max(160)).max(64),
  type: z.literal("foundry.approvals/waiting"),
  version: z.literal(1),
});

type Connection = z.infer<typeof connectionSchema>;

function sameList(left: readonly string[], right: readonly string[]): boolean {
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

export class EditorStateConnection {
  readonly #page: Window;
  readonly #onWaitingCapabilities?: (capabilities: readonly string[]) => void;
  #connection: Connection | null = null;
  #port: MessagePort | null = null;
  #dirty = false as boolean;
  #waiting: readonly string[] = [];

  constructor(
    page: Window,
    onWaitingCapabilities?: (capabilities: readonly string[]) => void
  ) {
    this.#page = page;
    this.#onWaitingCapabilities = onWaitingCapabilities;
  }

  start(): () => void {
    this.#page.addEventListener("message", this.#connect);
    this.#page.parent.postMessage(
      { type: "foundry.editor-state/ready", version: 1 },
      "*"
    );
    return () => {
      this.#page.removeEventListener("message", this.#connect);
      this.#disconnect();
    };
  }

  setDirty(dirty: boolean): void {
    if (dirty !== this.#dirty) {
      this.#dirty = dirty;
      this.#report();
    }
  }

  waitingCapabilities(): readonly string[] {
    return this.#waiting;
  }

  readonly #onPortMessage = (event: MessageEvent<unknown>): void => {
    const parsed = approvalsWaitingSchema.safeParse(event.data);
    if (!parsed.success) {
      return;
    }
    this.#setWaiting(parsed.data.capabilities);
  };

  readonly #connect = (event: MessageEvent<unknown>): void => {
    if (event.source !== this.#page.parent) {
      return;
    }
    const parsed = connectionSchema.safeParse(event.data);
    if (!parsed.success) {
      return;
    }
    const binding = new URL(this.#page.location.href).searchParams.get(
      "binding"
    );
    if (event.ports.length !== 1 || parsed.data.binding !== binding) {
      for (const port of event.ports) {
        port.close();
      }
      return;
    }
    this.#disconnect();
    this.#connection = parsed.data;
    this.#port = event.ports[0] ?? null;
    this.#port?.addEventListener("message", this.#onPortMessage);
    this.#port?.start?.();
    this.#report();
  };

  #setWaiting(next: readonly string[]): void {
    const unique = [...new Set(next)];
    if (sameList(this.#waiting, unique)) {
      return;
    }
    this.#waiting = unique;
    this.#onWaitingCapabilities?.(unique);
  }

  #report(): void {
    if (!(this.#port && this.#connection)) {
      return;
    }
    try {
      this.#port.postMessage({
        ...this.#connection,
        dirty: this.#dirty,
        type: "foundry.editor-state/report",
      });
    } catch {
      this.#disconnect();
    }
  }

  #disconnect(): void {
    if (this.#port) {
      this.#port.removeEventListener("message", this.#onPortMessage);
      this.#port.close();
      this.#port = null;
    }
    this.#connection = null;
    this.#setWaiting([]);
  }
}

export function useEditorState(dirty: boolean): {
  readonly waitingCapabilities: readonly string[];
} {
  const [waitingCapabilities, setWaitingCapabilities] = useState<
    readonly string[]
  >([]);
  const [connection] = useState(
    () => new EditorStateConnection(window, setWaitingCapabilities)
  );
  useLayoutEffect(() => connection.setDirty(dirty), [connection, dirty]);
  useEffect(() => connection.start(), [connection]);
  useEffect(() => {
    if (!dirty) {
      return;
    }
    const prevent = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", prevent);
    return () => window.removeEventListener("beforeunload", prevent);
  }, [dirty]);
  return { waitingCapabilities };
}
