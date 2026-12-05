import { useQuery } from "@tanstack/react-query";
import {
  type ChangeEvent,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { worksApi } from "~/app/api/client";
import { ApprovalDock } from "~/app/approvals/approval-dock";
import { useOptionalApprovals } from "~/app/approvals/approvals";
import { Button } from "~/app/components/button";
import {
  guardsEditorFrame,
  useEditorFrameState,
} from "~/app/modules/editor-frame-state";
import {
  RuntimeChangedBanner,
  UnsavedEditorDialog,
  useUnsavedEditorGuard,
} from "~/app/modules/editor-guard";
import type { ModuleAppEvent, ModuleSession } from "~/shared/modules";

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
  // Keep binding in the query key so switching bindings on the same module
  // tears down the old live session instead of reusing it across remount.
  const opened = useQuery({
    ...opening,
    queryKey: [...opening.queryKey, binding],
  });
  const retry = useCallback(() => opened.refetch(), [opened.refetch]);
  const state = opened.data;
  const error =
    opened.error?.message ??
    (state?.phase === "failed" ? state.message : undefined);
  const currentApp = readyApp(state);
  const [pinnedApp, setPinnedApp] = useState<ModuleSession>();
  const app = pinnedApp ?? currentApp;
  const [viewId, setViewId] = useState(search.get("view") ?? undefined);
  const view =
    app?.views.find((candidate) => candidate.id === viewId) ?? app?.views[0];
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const approvals = useOptionalApprovals();
  const pendingApprovals = useMemo(
    () => (approvals && moduleId ? approvals.pendingFor(moduleId) : []),
    [approvals, moduleId]
  );
  const waitingCapabilities = useMemo(
    () => pendingApprovals.map((request) => request.capability),
    [pendingApprovals]
  );
  const hasPendingApproval = pendingApprovals.length > 0;
  const editorState = useEditorFrameState(frame, {
    binding,
    origin: app?.origin ?? "",
    view: view?.id ?? "",
    waitingCapabilities,
  });
  const guarded = guardsEditorFrame(editorState);
  const pinsRuntime = guarded || binding !== null;

  useEffect(() => {
    if (!pinsRuntime) {
      setPinnedApp(undefined);
    } else if (currentApp) {
      setPinnedApp((previous) => previous ?? currentApp);
    }
  }, [currentApp, pinsRuntime]);

  const applyReload = useCallback(() => {
    if (currentApp) {
      setPinnedApp(currentApp);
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
    pinsRuntime &&
    pinnedApp !== undefined &&
    pinnedApp.origin !== currentApp?.origin;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ModuleAppHeader
        moduleId={moduleId}
        name={details.data?.name}
        onChangeView={guard.changeView}
        viewId={view?.id}
        views={app?.views}
      />
      {guard.pending && (
        <UnsavedEditorDialog
          action={guard.pending.kind}
          onConfirm={guard.confirmAction}
          onStay={guard.stay}
          state={editorState}
        />
      )}
      {runtimeChanged && (
        <RuntimeChangedBanner
          canReload={currentApp !== undefined}
          error={error}
          guarded={guarded}
          onReload={guard.reloadEditor}
          onRetry={retry}
        />
      )}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {error && !app ? (
          <div className="m-auto max-w-lg p-6 text-sm" role="alert">
            <p className="whitespace-pre-wrap">{error}</p>
            <Button className="mt-4" onClick={retry} variant="outline">
              Try again
            </Button>
          </div>
        ) : null}
        {app && view && (
          <>
            <iframe
              className="min-h-0 w-full flex-1 bg-white"
              inert={hasPendingApproval}
              key={`${app.origin}:${view.id}`}
              ref={setFrame}
              sandbox="allow-scripts allow-same-origin allow-forms"
              src={viewUrl(app.origin, view.path, binding)}
              title={view.title ?? details.data?.name ?? "Module app"}
            />
            {hasPendingApproval && (
              <div
                aria-hidden="true"
                className="pointer-events-auto absolute inset-0 z-10 bg-background/40 backdrop-blur-[1px]"
                data-testid="approval-iframe-shield"
              />
            )}
          </>
        )}
        {!(error || app) && (
          <p className="m-auto p-6 text-muted-foreground text-sm" role="status">
            {statusOf(state)}
          </p>
        )}
        <ApprovalDock moduleId={moduleId} />
      </div>
    </div>
  );
}
