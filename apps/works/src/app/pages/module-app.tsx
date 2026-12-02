import { useQuery } from "@tanstack/react-query";
import { type ChangeEvent, useCallback, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { worksApi } from "~/app/api/client";
import { Button } from "~/app/components/button";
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

export function ModuleAppPage() {
  const { moduleId = "" } = useParams<{ moduleId: string }>();
  const [search] = useSearchParams();
  return <ModuleAppSession key={`${moduleId}?${search.toString()}`} />;
}

function ModuleAppSession() {
  const { moduleId = "" } = useParams<{ moduleId: string }>();
  const [search] = useSearchParams();
  const binding = search.get("binding");
  const release = search.get("release");
  const details = useQuery(
    worksApi().modules.details.queryOptions({ input: { id: moduleId } })
  );
  const opening = worksApi().runtime.open.experimental_liveOptions({
    gcTime: 0,
    input: release ? { id: moduleId, release } : { id: moduleId },
    retry: false,
  });
  const opened = useQuery(opening);
  const retry = useCallback(() => opened.refetch(), [opened.refetch]);
  const state = opened.data;
  const error =
    opened.error?.message ??
    (state?.phase === "failed" ? state.message : undefined);
  const app = readyApp(state);
  const [viewId, setViewId] = useState(search.get("view") ?? undefined);
  const view =
    app?.views.find((candidate) => candidate.id === viewId) ?? app?.views[0];
  const changeView = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
    setViewId(event.currentTarget.value);
  }, []);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex shrink-0 items-center gap-3 px-6 py-3">
        <h1 className="min-w-0 flex-1 truncate font-semibold text-sm">
          {details.data?.name ?? "Opening module…"}
        </h1>
        {app && app.views.length > 1 && (
          <>
            <label className="sr-only" htmlFor="module-app-view">
              View
            </label>
            <select
              className="rounded bg-background text-xs"
              id="module-app-view"
              onChange={changeView}
              value={view?.id}
            >
              {app.views.map((candidate) => (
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
      {error ? (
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
