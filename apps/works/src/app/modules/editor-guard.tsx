import { type ChangeEvent, useCallback, useEffect, useState } from "react";
import { type BlockerFunction, useBlocker } from "react-router";
import { Button } from "~/app/components/button";
import { Dialog } from "~/app/components/dialog";
import type { EditorFrameState } from "./editor-frame-state";

type GuardedAction =
  | { readonly kind: "leave" }
  | { readonly kind: "reload" }
  | { readonly kind: "switch"; readonly viewId: string };

type PendingLocalAction = Exclude<GuardedAction, { readonly kind: "leave" }>;

function confirmationDescription(
  state: EditorFrameState,
  action: GuardedAction["kind"]
): string {
  const lead =
    state === "dirty"
      ? "This editor has unsaved changes."
      : "This editor may have unsaved changes.";
  switch (action) {
    case "reload":
      return `${lead} Reloading connects to the new runtime and discards unsaved work.`;
    case "switch":
      return `${lead} Switching views closes the current editor and discards unsaved work.`;
    default:
      return `${lead} Leaving closes the editor and discards unsaved work.`;
  }
}

function runtimeChangedMessage(
  error: string | undefined,
  guarded: boolean,
  canReload: boolean
): string {
  if (error) {
    return guarded
      ? `This editor's runtime stopped (${error}). Your open work is kept here, but this view cannot save until it reconnects.`
      : `This editor's runtime stopped (${error}). Try again to reconnect.`;
  }
  if (guarded) {
    return "This editor's runtime stopped or restarted. Your open work is kept here, but this view cannot save through the stopped runtime. Copy any unsaved work, then reload to reconnect.";
  }
  return canReload
    ? "This editor's runtime restarted. Reload to reconnect to the new runtime."
    : "This editor's runtime is restarting. Wait for it to reconnect, then reload.";
}

export function UnsavedEditorDialog({
  action,
  onConfirm,
  onStay,
  state,
}: {
  action: GuardedAction["kind"];
  onConfirm: () => void;
  onStay: () => void;
  state: EditorFrameState;
}) {
  return (
    <Dialog
      description={confirmationDescription(state, action)}
      onClose={onStay}
      title="Unsaved changes"
    >
      <div className="mt-6 flex justify-end gap-2">
        <Button onClick={onStay} size="sm" variant="outline">
          Stay
        </Button>
        <Button onClick={onConfirm} size="sm" variant="destructive">
          {action === "reload" ? "Reload anyway" : "Leave anyway"}
        </Button>
      </div>
    </Dialog>
  );
}

export function RuntimeChangedBanner({
  canReload,
  error,
  guarded,
  onReload,
  onRetry,
}: {
  canReload: boolean;
  error: string | undefined;
  guarded: boolean;
  onReload: () => void;
  onRetry: () => void;
}) {
  return (
    <div
      className="mx-6 mb-3 flex items-center gap-3 rounded-lg border border-border/60 px-4 py-3 text-xs"
      role="status"
    >
      <p className="min-w-0 flex-1">
        {runtimeChangedMessage(error, guarded, canReload)}
      </p>
      {canReload && (
        <Button onClick={onReload} size="sm" variant="outline">
          Reload editor
        </Button>
      )}
      {!canReload && error && (
        <Button onClick={onRetry} size="sm" variant="outline">
          Try again
        </Button>
      )}
    </div>
  );
}

export function useUnsavedEditorGuard({
  currentViewId,
  guarded,
  onReload,
  onSwitchView,
}: {
  currentViewId: string | undefined;
  guarded: boolean;
  onReload: () => void;
  onSwitchView: (viewId: string) => void;
}) {
  const blocksNavigation = useCallback<BlockerFunction>(
    ({ currentLocation, nextLocation }) =>
      guarded &&
      (currentLocation.pathname !== nextLocation.pathname ||
        currentLocation.search !== nextLocation.search),
    [guarded]
  );
  const blocker = useBlocker(blocksNavigation);
  const [pendingAction, setPendingAction] = useState<PendingLocalAction | null>(
    null
  );

  useEffect(() => {
    if (!guarded) {
      return;
    }
    const preventUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", preventUnload);
    return () => window.removeEventListener("beforeunload", preventUnload);
  }, [guarded]);

  useEffect(() => {
    if (guarded) {
      return;
    }
    setPendingAction(null);
    if (blocker.state === "blocked") {
      blocker.reset();
    }
  }, [blocker, guarded]);

  const changeView = useCallback(
    (event: ChangeEvent<HTMLSelectElement>) => {
      const next = event.currentTarget.value;
      if (next === currentViewId) {
        return;
      }
      if (guarded) {
        setPendingAction({ kind: "switch", viewId: next });
      } else {
        onSwitchView(next);
      }
    },
    [currentViewId, guarded, onSwitchView]
  );

  const reloadEditor = useCallback(() => {
    if (guarded) {
      setPendingAction({ kind: "reload" });
    } else {
      onReload();
    }
  }, [guarded, onReload]);

  const pending: GuardedAction | null =
    blocker.state === "blocked" ? { kind: "leave" } : pendingAction;

  const stay = useCallback(() => {
    setPendingAction(null);
    blocker.reset?.();
  }, [blocker]);

  const confirmAction = useCallback(() => {
    if (!pending) {
      return;
    }
    setPendingAction(null);
    switch (pending.kind) {
      case "reload":
        onReload();
        break;
      case "switch":
        onSwitchView(pending.viewId);
        break;
      default:
        blocker.proceed?.();
        break;
    }
  }, [blocker, onReload, onSwitchView, pending]);

  return {
    changeView,
    confirmAction,
    pending,
    reloadEditor,
    stay,
  };
}
