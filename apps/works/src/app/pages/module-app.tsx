import { useQuery } from "@tanstack/react-query";
import { type ChangeEvent, useCallback, useEffect, useState } from "react";
import {
  type BlockerFunction,
  Link,
  useBlocker,
  useParams,
  useSearchParams,
} from "react-router";
import { worksApi } from "~/app/api/client";
import { Button } from "~/app/components/button";
import { Dialog } from "~/app/components/dialog";
import {
  type EditorFrameState,
  guardsEditorFrame,
  useEditorFrameState,
} from "~/app/modules/editor-frame-state";
import type { ModuleAppEvent, ModuleSession } from "~/shared/modules";

type PendingAction =
  | { readonly kind: "reload" }
  | { readonly kind: "view"; readonly viewId: string };

type GuardedActionKind = "leave" | "reload" | "switch";

function viewUrl(origin: string, path: string, binding: string | null): string {
  const url = new URL(path, `${origin}/`);
  if (binding) {
    url.searchParams.set("binding", binding);
  }
  return url.toString();
}

function statusOf(state: ModuleAppEvent | undefined): string {
  if (state?.phase === "building") {
    return `Preparing your module… ${state.step}`;
  }
  if (state?.phase === "restarting") {
    return "Restarting your module with its updated access…";
  }
  return "Opening your module…";
}

function readyApp(
  state: ModuleAppEvent | undefined
): ModuleSession | undefined {
  return state?.phase === "ready" ? state.app : undefined;
}

function confirmationTitle(state: EditorFrameState): string {
  if (state === "saving") {
    return "Save in progress";
  }
  if (state === "conflict") {
    return "Unresolved save conflict";
  }
  if (state === "error") {
    return "Changes not saved";
  }
  return "Unsaved changes";
}

function confirmationDescription(
  state: EditorFrameState,
  action: GuardedActionKind
): string {
  let consequence = "Leaving closes the editor and discards unsaved work.";
  if (action === "reload") {
    consequence =
      "Reloading connects to the new runtime and discards unsaved work.";
  } else if (action === "switch") {
    consequence =
      "Switching views closes the current editor and discards unsaved work.";
  }
  switch (state) {
    case "dirty":
      return `This editor has unsaved changes. ${consequence}`;
    case "saving":
      return `This editor is still saving your changes. ${consequence}`;
    case "conflict":
      return `This editor has an unresolved save conflict. ${consequence}`;
    case "error":
      return `This editor could not save its latest changes. ${consequence}`;
    default:
      return `This editor may have unsaved changes. ${consequence}`;
  }
}

function UnsavedEditorDialog({
  action,
  onConfirm,
  onStay,
  state,
}: {
  action: GuardedActionKind;
  onConfirm: () => void;
  onStay: () => void;
  state: EditorFrameState;
}) {
  return (
    <Dialog
      description={confirmationDescription(state, action)}
      onClose={onStay}
      title={confirmationTitle(state)}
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

function RuntimeChangedBanner({
  canReload,
  error,
  onReload,
  onRetry,
}: {
  canReload: boolean;
  error: string | undefined;
  onReload: () => void;
  onRetry: () => void;
}) {
  return (
    <div
      className="mx-6 mb-3 flex items-center gap-3 rounded-lg border border-border/60 px-4 py-3 text-xs"
      role="status"
    >
      <p className="min-w-0 flex-1">
        {error
          ? `This editor's runtime stopped (${error}). Your open work is kept here, but this view cannot save until it reconnects.`
          : "This editor's runtime stopped or restarted. Your open work is kept here, but this view cannot save through the stopped runtime. Copy any unsaved work, then reload to reconnect."}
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

function useUnsavedEditorGuard({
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

  const [pendingAction, setPendingAction] = useState<PendingAction | null>(
    null
  );

  const changeView = useCallback(
    (event: ChangeEvent<HTMLSelectElement>) => {
      const next = event.currentTarget.value;
      if (next === currentViewId) {
        return;
      }
      if (guarded) {
        setPendingAction({ kind: "view", viewId: next });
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

  const asking = blocker.state === "blocked" || pendingAction !== null;
  let actionKind: GuardedActionKind = "switch";
  if (blocker.state === "blocked") {
    actionKind = "leave";
  } else if (pendingAction?.kind === "reload") {
    actionKind = "reload";
  }

  const stay = useCallback(() => {
    setPendingAction(null);
    blocker.reset?.();
  }, [blocker]);

  const confirmAction = useCallback(() => {
    if (blocker.state === "blocked") {
      setPendingAction(null);
      blocker.proceed?.();
      return;
    }
    if (pendingAction?.kind === "view") {
      onSwitchView(pendingAction.viewId);
    } else if (pendingAction?.kind === "reload") {
      onReload();
    }
    setPendingAction(null);
  }, [blocker, onReload, onSwitchView, pendingAction]);

  return {
    actionKind,
    asking,
    changeView,
    confirmAction,
    reloadEditor,
    stay,
  };
}

function nextDisplayedApp(
  previous: ModuleSession | undefined,
  current: ModuleSession,
  guarded: boolean,
  binding: string | null
): ModuleSession {
  if (!previous) {
    return current;
  }
  if (!guarded && binding === null && current.origin !== previous.origin) {
    return current;
  }
  return previous;
}

function ModuleAppHeader({
  moduleId,
  name,
  onChangeView,
  viewId,
  views,
}: {
  moduleId: string;
  name: string | undefined;
  onChangeView: (event: ChangeEvent<HTMLSelectElement>) => void;
  viewId: string | undefined;
  views: ModuleSession["views"] | undefined;
}) {
  return (
    <header className="flex shrink-0 items-center gap-3 px-6 py-3">
      <h1 className="min-w-0 flex-1 truncate font-semibold text-sm">
        {name ?? "Opening module…"}
      </h1>
      {views && views.length > 1 && (
        <>
          <label className="sr-only" htmlFor="module-app-view">
            View
          </label>
          <select
            className="rounded bg-background text-xs"
            id="module-app-view"
            onChange={onChangeView}
            value={viewId}
          >
            {views.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.title ?? candidate.id}
              </option>
            ))}
          </select>
        </>
      )}
      <Link
        className="text-muted-foreground text-xs hover:text-foreground"
        to={`/modules/${encodeURIComponent(moduleId)}`}
      >
        Manage module
      </Link>
    </header>
  );
}

export function ModuleAppPage() {
  const { moduleId = "" } = useParams<{ moduleId: string }>();
  const [search] = useSearchParams();
  return <ModuleAppSession key={`${moduleId}?${search.toString()}`} />;
}

function ModuleAppSession() {
  const { moduleId = "" } = useParams<{ moduleId: string }>();
  const [search] = useSearchParams();
  const binding = search.get("binding") || null;
  const release = search.get("release");
  const details = useQuery(
    worksApi().modules.details.queryOptions({ input: { id: moduleId } })
  );
  const opening = worksApi().runtime.open.experimental_liveOptions({
    gcTime: 0,
    input: release ? { id: moduleId, release } : { id: moduleId },
    retry: false,
  });
  const opened = useQuery({
    ...opening,
    queryKey: [...opening.queryKey, { binding, view: search.get("view") }],
  });
  const retry = useCallback(() => opened.refetch(), [opened.refetch]);
  const state = opened.data;
  const error =
    opened.error?.message ??
    (state?.phase === "failed" ? state.message : undefined);
  const currentApp = readyApp(state);
  const [displayedApp, setDisplayedApp] = useState<ModuleSession>();
  const app = displayedApp ?? currentApp;
  const [viewId, setViewId] = useState(search.get("view") ?? undefined);
  const view =
    app?.views.find((candidate) => candidate.id === viewId) ?? app?.views[0];
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const editorState = useEditorFrameState(frame, {
    binding,
    origin: app?.origin ?? "",
    view: view?.id ?? "",
  });
  const guarded = guardsEditorFrame(editorState);

  useEffect(() => {
    if (!currentApp) {
      return;
    }
    setDisplayedApp((previous) =>
      nextDisplayedApp(previous, currentApp, guarded, binding)
    );
  }, [binding, currentApp, guarded]);

  const applyReload = useCallback(() => {
    if (currentApp) {
      setDisplayedApp(currentApp);
    } else {
      retry();
    }
  }, [currentApp, retry]);

  const guard = useUnsavedEditorGuard({
    currentViewId: view?.id,
    guarded,
    onReload: applyReload,
    onSwitchView: setViewId,
  });

  const runtimeChanged =
    displayedApp !== undefined &&
    displayedApp.origin !== currentApp?.origin &&
    (guarded || binding !== null);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ModuleAppHeader
        moduleId={moduleId}
        name={details.data?.name}
        onChangeView={guard.changeView}
        viewId={view?.id}
        views={app?.views}
      />
      {guard.asking && (
        <UnsavedEditorDialog
          action={guard.actionKind}
          onConfirm={guard.confirmAction}
          onStay={guard.stay}
          state={editorState}
        />
      )}
      {runtimeChanged && (
        <RuntimeChangedBanner
          canReload={currentApp !== undefined}
          error={error}
          onReload={guard.reloadEditor}
          onRetry={retry}
        />
      )}
      {error && !app ? (
        <div className="m-auto max-w-lg p-6 text-sm" role="alert">
          <p className="whitespace-pre-wrap">{error}</p>
          <Button className="mt-4" onClick={retry} variant="outline">
            Try again
          </Button>
        </div>
      ) : null}
      {app && view && (
        <iframe
          className="min-h-0 w-full flex-1 bg-white"
          ref={setFrame}
          sandbox="allow-scripts allow-same-origin allow-forms"
          src={viewUrl(app.origin, view.path, binding)}
          title={view.title ?? details.data?.name ?? "Module app"}
        />
      )}
      {!(error || app) && (
        <p className="m-auto p-6 text-muted-foreground text-sm" role="status">
          {statusOf(state)}
        </p>
      )}
    </div>
  );
}
