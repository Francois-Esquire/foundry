import { type SessionEvent, toolResultStatus } from "@foundry/agents/session";
import { type AuthoringItem, appendText } from "~/shared/authoring";

export type TranscriptUpdate =
  | {
      readonly delta: string;
      readonly items: readonly AuthoringItem[];
      readonly kind: "text";
    }
  | { readonly items: readonly AuthoringItem[]; readonly kind: "turn" };

export function applySessionEvent(
  items: readonly AuthoringItem[],
  event: SessionEvent
): TranscriptUpdate | null {
  if (event.type === "text-delta") {
    return {
      delta: event.delta,
      items: appendText([...items], event.delta),
      kind: "text",
    };
  }
  if (event.type === "tool-call" && event.name !== "ask_user") {
    return {
      items: [
        ...items,
        {
          id: event.toolCallId,
          kind: "tool",
          name: event.name,
          status: "running",
        },
      ],
      kind: "turn",
    };
  }
  if (event.type === "tool-result" && !event.preliminary) {
    const status = toolResultStatus(event);
    const denial =
      status === "denied"
        ? (event.reason ?? "Tool call execution denied.")
        : undefined;
    return {
      items: items.map((item) => {
        if (item.kind !== "tool" || item.id !== event.toolCallId) {
          return item;
        }
        if (denial !== undefined) {
          return { ...item, reason: denial, status: "denied" };
        }
        return {
          ...item,
          status: status === "failed" ? "failed" : "complete",
        };
      }),
      kind: "turn",
    };
  }
  return null;
}

export function hasOpenInput(items: readonly AuthoringItem[]): boolean {
  return items.some(isOpenInput);
}

export function settleOpenItems(
  items: readonly AuthoringItem[]
): AuthoringItem[] {
  return items.map((item) => {
    if (item.kind === "tool" && item.status === "running") {
      return { ...item, status: "cancelled" };
    }
    if (isOpenInput(item)) {
      return { ...item, status: "cancelled" } as AuthoringItem;
    }
    return item;
  });
}

export function interruptOpenItems(
  items: readonly AuthoringItem[]
): AuthoringItem[] {
  return items.map((item) => {
    if (isOpenInput(item)) {
      return { ...item, status: "interrupted" } as AuthoringItem;
    }
    if (item.kind === "tool" && item.status === "running") {
      return { ...item, status: "cancelled" };
    }
    return item;
  });
}

function isOpenInput(item: AuthoringItem): boolean {
  return (
    (item.kind === "question" || item.kind === "approval") &&
    item.status === "open"
  );
}
