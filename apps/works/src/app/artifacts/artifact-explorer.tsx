import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ExternalLinkIcon, PlusIcon, SearchIcon } from "lucide-react";
import {
  type ChangeEvent,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useState,
} from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { worksApi } from "~/app/api/client";
import { Button } from "~/app/components/button";
import { Input } from "~/app/components/input";
import { TabBar, TabPanel } from "~/app/components/tab-bar";
import { cn } from "~/app/lib/cn";
import type { ArtifactCursor, ArtifactItem } from "~/shared/artifacts";
import { ArtifactOpenerDialog, useArtifactOpener } from "./artifact-opener";
import { artifactKind, formatBytes } from "./artifact-type";
import { CreateArtifactDialog } from "./create-artifact-dialog";
import { useArtifactsWatch } from "./use-artifacts-watch";

const STATUS_TABS = [
  { id: "active", label: "Active" },
  { id: "archived", label: "Archived" },
] as const;

const EXPLORER_PAGE_SIZE = 50;

type StatusTab = (typeof STATUS_TABS)[number]["id"];

const updatedFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function ArtifactPreview({ artifact }: { artifact: ArtifactItem }) {
  const { icon: Icon } = artifactKind(artifact.type);
  const thumbnail = useQuery({
    ...worksApi().artifacts.thumbnail.queryOptions({
      input: {
        ...(artifact.contentId === null
          ? {}
          : { contentId: artifact.contentId }),
        id: artifact.id,
      },
    }),
    enabled: artifact.hasThumbnail,
  });
  const [broken, setBroken] = useState(false);
  const fail = useCallback(() => setBroken(true), []);
  const url = broken ? undefined : thumbnail.data?.dataUrl;

  return (
    <div
      aria-hidden="true"
      className="flex aspect-[4/3] items-center justify-center overflow-hidden rounded-xl bg-muted/50"
      data-preview={url ? "thumbnail" : "icon"}
    >
      {url ? (
        // biome-ignore lint/a11y/noNoninteractiveElementInteractions: image load error fallback, not a user interaction.
        <img
          alt=""
          className="size-full object-cover"
          height={150}
          onError={fail}
          src={url}
          width={200}
        />
      ) : (
        <Icon className="size-9 text-muted-foreground/70" />
      )}
    </div>
  );
}

function ArtifactCard({
  artifact,
  busy,
  onOpen,
  onOpenWith,
}: {
  artifact: ArtifactItem;
  busy: boolean;
  onOpen: (id: string) => void;
  onOpenWith: (id: string) => void;
}) {
  const { label } = artifactKind(artifact.type);
  const handleOpen = useCallback(
    () => onOpen(artifact.id),
    [artifact.id, onOpen]
  );
  const handleOpenWith = useCallback(
    () => onOpenWith(artifact.id),
    [artifact.id, onOpenWith]
  );
  return (
    <li className="flex h-full flex-col rounded-2xl border border-border/40 bg-card/90 text-card-foreground shadow-sm transition-colors hover:border-border hover:bg-card">
      <Link
        className="group flex flex-1 flex-col gap-3 rounded-t-2xl p-3.5 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
        to={`/artifacts/${encodeURIComponent(artifact.id)}`}
      >
        <ArtifactPreview artifact={artifact} />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-start justify-between gap-2">
            <h2 className="truncate font-medium text-sm group-hover:text-foreground">
              {artifact.name}
            </h2>
            <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground">
              {label}
            </span>
          </div>
          {artifact.description !== null && (
            <p className="line-clamp-2 text-muted-foreground text-xs">
              {artifact.description}
            </p>
          )}
        </div>
        <div className="flex items-center justify-between gap-2 text-[0.6875rem] text-muted-foreground">
          <span>
            {String(artifact.fileCount)}{" "}
            {artifact.fileCount === 1 ? "file" : "files"} ·{" "}
            {formatBytes(artifact.byteLength)}
          </span>
          <span>{updatedFormat.format(new Date(artifact.updatedAt))}</span>
        </div>
      </Link>
      {artifact.status !== "archived" && (
        <div className="flex items-center gap-1.5 border-border/40 border-t px-3.5 py-2">
          <Button
            disabled={busy}
            onClick={handleOpen}
            size="xs"
            variant="secondary"
          >
            <ExternalLinkIcon className="size-3" />
            Open
          </Button>
          <Button
            disabled={busy}
            onClick={handleOpenWith}
            size="xs"
            variant="ghost"
          >
            Open with…
          </Button>
        </div>
      )}
    </li>
  );
}

function TypeFilterChip({
  active,
  label,
  mime,
  onSelect,
}: {
  active: boolean;
  label: string;
  mime: string | undefined;
  onSelect: (mime: string | undefined) => void;
}) {
  const handleClick = useCallback(() => {
    onSelect(active ? undefined : mime);
  }, [active, mime, onSelect]);
  return (
    <button
      className={cn(
        "rounded-full px-3 py-1 text-xs transition-colors",
        active
          ? "bg-foreground text-background"
          : "bg-muted text-muted-foreground hover:text-foreground"
      )}
      onClick={handleClick}
      type="button"
    >
      {label}
    </button>
  );
}

export function ArtifactExplorer() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [creating, setCreating] = useState(false);
  const [knownTypes, setKnownTypes] = useState<readonly string[]>([]);
  const opener = useArtifactOpener();

  const tab: StatusTab =
    params.get("status") === "archived" ? "archived" : "active";
  const queryText = params.get("q") ?? "";
  const deferredQuery = useDeferredValue(queryText.trim());
  const selectedType = params.get("type") ?? undefined;

  useArtifactsWatch();

  const listed = useInfiniteQuery(
    worksApi().artifacts.list.infiniteOptions({
      getNextPageParam: (lastPage) => lastPage.nextCursor,
      initialPageParam: undefined as ArtifactCursor | undefined,
      input: (pageParam) => ({
        ...(pageParam === undefined ? {} : { cursor: pageParam }),
        limit: EXPLORER_PAGE_SIZE,
        ...(deferredQuery.length > 0 ? { query: deferredQuery } : {}),
        ...(tab === "archived" ? { status: "archived" as const } : {}),
        ...(selectedType === undefined ? {} : { type: selectedType }),
      }),
    })
  );

  const items = useMemo(
    () => listed.data?.pages.flatMap((page) => page.items) ?? [],
    [listed.data?.pages]
  );

  const total = listed.data?.pages[0]?.total;

  useEffect(() => {
    setKnownTypes((current) => {
      const merged = new Set(current);
      for (const item of items) {
        merged.add(item.type);
      }
      if (selectedType !== undefined) {
        merged.add(selectedType);
      }
      const next = [...merged].sort((left, right) => left.localeCompare(right));
      if (
        next.length === current.length &&
        next.every((value, index) => value === current[index])
      ) {
        return current;
      }
      return next;
    });
  }, [items, selectedType]);

  const setTab = useCallback(
    (nextTab: StatusTab) => {
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          if (nextTab === "active") {
            next.delete("status");
          } else {
            next.set("status", nextTab);
          }
          return next;
        },
        { replace: true }
      );
    },
    [setParams]
  );

  const handleSearch = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const { value } = event.target;
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          if (value.length === 0) {
            next.delete("q");
          } else {
            next.set("q", value);
          }
          return next;
        },
        { replace: true }
      );
    },
    [setParams]
  );

  const selectType = useCallback(
    (mime: string | undefined) => {
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          if (mime === undefined) {
            next.delete("type");
          } else {
            next.set("type", mime);
          }
          return next;
        },
        { replace: true }
      );
    },
    [setParams]
  );

  const openCreate = useCallback(() => setCreating(true), []);
  const closeCreate = useCallback(() => setCreating(false), []);
  const handleCreated = useCallback(
    (id: string) => {
      setCreating(false);
      queryClient
        .invalidateQueries({ queryKey: worksApi().artifacts.list.key() })
        .catch(() => undefined);
      Promise.resolve(navigate(`/artifacts/${encodeURIComponent(id)}`)).catch(
        () => undefined
      );
    },
    [navigate, queryClient]
  );
  const loadMore = useCallback(() => {
    listed.fetchNextPage().catch(() => undefined);
  }, [listed]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-sans font-semibold text-3xl tracking-tight">
            Artifacts
          </h1>
          <p className="mt-1 text-muted-foreground text-sm">
            Manage files and outputs created across Works.
          </p>
        </div>
        <Button onClick={openCreate} size="sm">
          <PlusIcon className="size-4" />
          New artifact
        </Button>
      </div>

      <TabBar
        label="Artifact status"
        onChange={setTab}
        tabs={STATUS_TABS}
        value={tab}
      >
        <TabPanel className="space-y-5 pt-5" value={tab}>
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-56 flex-1 sm:max-w-xs">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="Search artifacts"
                className="pl-9"
                onChange={handleSearch}
                placeholder="Search by name, type, or ID…"
                value={queryText}
              />
            </div>

            {knownTypes.length > 0 && (
              <fieldset
                aria-label="Filter by type"
                className="flex flex-wrap items-center gap-1.5 border-0 p-0"
              >
                <TypeFilterChip
                  active={selectedType === undefined}
                  label="All"
                  mime={undefined}
                  onSelect={selectType}
                />
                {knownTypes.map((mime) => {
                  const { label } = artifactKind(mime);
                  return (
                    <TypeFilterChip
                      active={selectedType === mime}
                      key={mime}
                      label={label}
                      mime={mime}
                      onSelect={selectType}
                    />
                  );
                })}
              </fieldset>
            )}
          </div>

          {listed.isLoading && (
            <p className="text-muted-foreground text-sm">Loading artifacts…</p>
          )}

          {listed.error && (
            <p className="text-destructive text-sm" role="alert">
              Artifacts could not be loaded. {listed.error.message}
            </p>
          )}

          {!(listed.isLoading || listed.error) && items.length === 0 && (
            <div className="rounded-2xl border border-border/50 border-dashed p-10 text-center">
              <p className="font-medium text-sm">
                {tab === "archived"
                  ? "No archived artifacts"
                  : "No artifacts yet"}
              </p>
              <p className="mt-1 text-muted-foreground text-xs">
                {tab === "archived"
                  ? "Archived artifacts appear here so you can restore or permanently delete them."
                  : "Create an artifact to store documents, workbooks, or structured outputs."}
              </p>
              {tab === "active" && (
                <Button
                  className="mt-4"
                  onClick={openCreate}
                  size="sm"
                  variant="outline"
                >
                  <PlusIcon className="size-4" />
                  New artifact
                </Button>
              )}
            </div>
          )}

          {items.length > 0 && (
            <>
              <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {items.map((artifact) => (
                  <ArtifactCard
                    artifact={artifact}
                    busy={opener.state.step === "working"}
                    key={artifact.id}
                    onOpen={opener.open}
                    onOpenWith={opener.openWith}
                  />
                ))}
              </ul>
              {listed.hasNextPage && (
                <div className="flex items-center justify-between pt-2">
                  <span className="text-muted-foreground text-xs">
                    Showing {String(items.length)}
                    {total === undefined ? "" : ` of ${String(total)}`}
                  </span>
                  <Button
                    disabled={listed.isFetchingNextPage}
                    onClick={loadMore}
                    size="sm"
                    variant="outline"
                  >
                    {listed.isFetchingNextPage ? "Loading…" : "Load more"}
                  </Button>
                </div>
              )}
            </>
          )}
        </TabPanel>
      </TabBar>

      {creating && (
        <CreateArtifactDialog onClose={closeCreate} onCreated={handleCreated} />
      )}
      <ArtifactOpenerDialog opener={opener} />
    </div>
  );
}
