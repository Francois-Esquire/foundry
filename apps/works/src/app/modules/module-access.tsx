import type { RestrictionKind } from "@foundry/authorization";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type ChangeEvent,
  type FormEvent,
  useCallback,
  useId,
  useState,
} from "react";
import { worksApi } from "~/app/api/client";
import { Button } from "~/app/components/button";
import { Input } from "~/app/components/input";
import {
  type ModuleAccessRequestView,
  type ModuleAccessRestrictionView,
  type ModuleAccessView,
  SCOPE_AREAS,
} from "~/shared/module-access";

const STATUS: Record<
  NonNullable<ModuleAccessView["installation"]>["status"],
  string
> = {
  active: "Running",
  detached: "Detached",
  failed: "Last start failed",
  idle: "Stopped",
  starting: "Starting",
  stopping: "Stopping",
};

const RESTRICTION_KIND: Record<RestrictionKind, string> = {
  deny: "Deny",
  "require-direct-grant": "Require direct grant",
};

const NETWORK_NOTE =
  "Only HTTPS to these destinations is allowed. Approving, revoking, or restricting network access stops and restarts the app if it is open.";

const PRIVATE_FILES = {
  installation: "Kept on this device between runs",
  none: "Discarded whenever the app stops. To keep it, set persistence.files to installation in foundry.module.json.",
} as const;

function requestName(request: ModuleAccessRequestView) {
  return request.kind === "network"
    ? "Network access"
    : (request.alias ?? request.capability);
}

function requestState(request: ModuleAccessRequestView) {
  if (request.blockedBy) {
    return `${RESTRICTION_KIND[request.blockedBy.kind]}: ${request.blockedBy.reason}`;
  }
  if (request.approved) {
    return "Approved";
  }
  if (request.availability === "unknown") {
    return "Not available on this host";
  }
  if (request.availability === "denied") {
    return "Refused by this host";
  }
  return request.required ? "Needs approval to start" : "Not approved";
}

function RequestItem({
  approve,
  busy,
  request,
}: {
  approve: (capability: string) => void;
  busy: boolean;
  request: ModuleAccessRequestView;
}) {
  const name = requestName(request);
  const onApprove = useCallback(
    () => approve(request.capability),
    [approve, request.capability]
  );
  return (
    <li className="rounded-xl border border-border/40 p-3">
      <div className="flex items-center gap-2">
        <span className="mr-auto font-medium text-xs">{name}</span>
        <span className="text-muted-foreground text-xs">
          {request.required ? "Required" : "Optional"}
        </span>
      </div>
      <p className="mt-1 font-mono text-muted-foreground text-xs">
        {request.capability}@{request.version}
      </p>
      <p className="mt-1 text-xs">{request.reason}</p>
      {request.destinations && (
        <p className="mt-1 text-xs">
          Destinations: {request.destinations.join(", ")}
        </p>
      )}
      {request.scope && (
        <p className="mt-1 text-xs">
          {SCOPE_AREAS[request.scope.area]}: {request.scope.reaches.join(", ")}
        </p>
      )}
      {request.kind === "network" && (
        <p className="mt-1 text-muted-foreground text-xs">{NETWORK_NOTE}</p>
      )}
      <div className="mt-2 flex items-center gap-2">
        <span
          className={
            request.blockedBy
              ? "mr-auto text-destructive text-xs"
              : "mr-auto text-xs"
          }
        >
          {requestState(request)}
        </span>
        {!request.approved && request.availability === "available" && (
          <Button
            aria-label={`Approve ${name}`}
            disabled={busy}
            onClick={onApprove}
            size="xs"
          >
            Approve
          </Button>
        )}
      </div>
    </li>
  );
}

function GrantItem({
  busy,
  grant,
  revoke,
}: {
  busy: boolean;
  grant: ModuleAccessView["grants"][number];
  revoke: (capability: string) => void;
}) {
  const onRevoke = useCallback(
    () => revoke(grant.capability),
    [revoke, grant.capability]
  );
  return (
    <li className="flex items-center gap-2 py-1">
      <span className="mr-auto font-mono text-xs">
        {grant.capability}@{grant.version}
        {grant.current ? "" : " (not requested by this version)"}
      </span>
      {grant.kind === "network" && (
        <span className="text-muted-foreground text-xs">
          Revoking stops and restarts the app
        </span>
      )}
      <Button
        aria-label={`Revoke ${grant.capability}`}
        disabled={busy}
        onClick={onRevoke}
        size="xs"
        variant="destructive"
      >
        Revoke
      </Button>
    </li>
  );
}

function RestrictionItem({
  busy,
  lift,
  restriction,
}: {
  busy: boolean;
  lift: (restrictionId: string) => void;
  restriction: ModuleAccessRestrictionView;
}) {
  const onLift = useCallback(
    () => lift(restriction.id),
    [lift, restriction.id]
  );
  return (
    <li className="flex items-center gap-2 py-1">
      <div className="mr-auto min-w-0 text-xs">
        <span className="font-mono">{restriction.target}</span>{" "}
        <span className="text-muted-foreground">
          · {RESTRICTION_KIND[restriction.kind]}
        </span>
        <p className="text-muted-foreground">{restriction.reason}</p>
      </div>
      {restriction.liftable ? (
        <Button
          aria-label={`Lift restriction on ${restriction.target}`}
          disabled={busy}
          onClick={onLift}
          size="xs"
          variant="outline"
        >
          Lift
        </Button>
      ) : (
        <span className="text-muted-foreground text-xs">Host restriction</span>
      )}
    </li>
  );
}

function RestrictionForm({
  busy,
  onSubmit,
  suggestions,
}: {
  busy: boolean;
  onSubmit: (
    input: { capability: string; kind: RestrictionKind; reason: string },
    reset: () => void
  ) => void;
  suggestions: readonly string[];
}) {
  const listId = useId();
  const [capability, setCapability] = useState("");
  const [kind, setKind] = useState<RestrictionKind>("deny");
  const [reason, setReason] = useState("");

  const changeCapability = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => setCapability(event.target.value),
    []
  );
  const changeKind = useCallback(
    (event: ChangeEvent<HTMLSelectElement>) =>
      setKind(event.target.value as RestrictionKind),
    []
  );
  const changeReason = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => setReason(event.target.value),
    []
  );
  const submit = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      const trimmedCapability = capability.trim();
      const trimmedReason = reason.trim();
      if (!(trimmedCapability && trimmedReason)) {
        return;
      }
      onSubmit(
        { capability: trimmedCapability, kind, reason: trimmedReason },
        () => {
          setCapability("");
          setReason("");
        }
      );
    },
    [capability, kind, onSubmit, reason]
  );

  return (
    <form
      aria-label="Add restriction"
      className="mt-3 flex flex-col gap-2 rounded-xl border border-border/40 p-3"
      onSubmit={submit}
    >
      <div className="flex flex-wrap gap-2">
        <Input
          aria-label="Restriction capability"
          className="h-7 min-w-32 flex-1 font-mono text-xs"
          disabled={busy}
          list={suggestions.length > 0 ? listId : undefined}
          onChange={changeCapability}
          placeholder="Capability (e.g. network)"
          value={capability}
        />
        {suggestions.length > 0 && (
          <datalist id={listId}>
            {suggestions.map((item) => (
              <option key={item} value={item} />
            ))}
          </datalist>
        )}
        <select
          aria-label="Restriction kind"
          className="h-7 rounded-md border border-border bg-background px-2 text-xs"
          disabled={busy}
          onChange={changeKind}
          value={kind}
        >
          <option value="deny">Deny</option>
          <option value="require-direct-grant">Require direct grant</option>
        </select>
      </div>
      <div className="flex gap-2">
        <Input
          aria-label="Restriction reason"
          className="h-7 flex-1 text-xs"
          disabled={busy}
          onChange={changeReason}
          placeholder="Reason for restriction"
          value={reason}
        />
        <Button
          disabled={busy || !capability.trim() || !reason.trim()}
          size="xs"
          type="submit"
          variant="outline"
        >
          Add restriction
        </Button>
      </div>
    </form>
  );
}

export function ModuleAccessPanel({ moduleId }: { moduleId: string }) {
  const api = worksApi();
  const queryClient = useQueryClient();
  const queryKey = api.access.get.queryKey({ input: { id: moduleId } });
  const view = useQuery(
    api.access.get.queryOptions({ input: { id: moduleId } })
  );
  const update = {
    onSuccess: async (updated: ModuleAccessView) => {
      queryClient.setQueryData(queryKey, updated);
      await queryClient.invalidateQueries({
        queryKey: api.power.get.queryKey({ input: { id: moduleId } }),
      });
    },
  };
  const approve = useMutation(api.access.approve.mutationOptions(update));
  const revoke = useMutation(api.access.revoke.mutationOptions(update));
  const restrict = useMutation(api.access.restrict.mutationOptions(update));
  const liftRestriction = useMutation(
    api.access.liftRestriction.mutationOptions(update)
  );
  const busy =
    approve.isPending ||
    revoke.isPending ||
    restrict.isPending ||
    liftRestriction.isPending;

  const onApprove = useCallback(
    (capability: string) => approve.mutate({ capability, id: moduleId }),
    [approve.mutate, moduleId]
  );
  const onRevoke = useCallback(
    (capability: string) => revoke.mutate({ capability, id: moduleId }),
    [revoke.mutate, moduleId]
  );
  const onLift = useCallback(
    (restrictionId: string) =>
      liftRestriction.mutate({ id: moduleId, restrictionId }),
    [liftRestriction.mutate, moduleId]
  );
  const onRestrict = useCallback(
    (
      input: { capability: string; kind: RestrictionKind; reason: string },
      reset: () => void
    ) => {
      restrict.mutate({ ...input, id: moduleId }, { onSuccess: reset });
    },
    [moduleId, restrict]
  );
  const retry = useCallback(() => {
    view.refetch().catch(() => undefined);
  }, [view.refetch]);
  const { data } = view;
  const error =
    approve.error ?? revoke.error ?? restrict.error ?? liftRestriction.error;
  const suggestions = data
    ? [...new Set(data.requests.map((request) => request.capability))]
    : [];
  return (
    <section aria-labelledby="module-access-heading" className="min-w-0">
      <h2 className="font-medium text-sm" id="module-access-heading">
        Access
      </h2>
      <p className="mt-1 text-muted-foreground text-xs">
        A Module's requests grant nothing until you approve them here. Module
        settings never approve access.
      </p>
      {view.error && (
        <div className="mt-3 text-xs" role="alert">
          <p>{view.error.message}</p>
          <Button onClick={retry} size="xs" variant="outline">
            Try again
          </Button>
        </div>
      )}
      {view.isPending && (
        <p className="mt-3 text-muted-foreground text-xs">Loading access…</p>
      )}
      {data && (
        <>
          <p className="mt-3 text-xs">
            {data.version
              ? `Requests of version ${data.version.tag}`
              : "Build a release to review what it requests."}
            {data.installation ? ` · ${STATUS[data.installation.status]}` : ""}
          </p>
          <h3 className="mt-4 font-medium text-xs">Access scope</h3>
          <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
            <dt className="text-muted-foreground">Artifacts</dt>
            <dd>
              {data.scope.artifacts.length > 0
                ? data.scope.artifacts.join(", ")
                : "None"}
            </dd>
            <dt className="text-muted-foreground">Workflows</dt>
            <dd>
              {data.scope.workflows.length > 0
                ? data.scope.workflows.join(", ")
                : "No workflows"}
            </dd>
            <dt className="text-muted-foreground">Network</dt>
            <dd>
              {data.scope.network.length > 0
                ? data.scope.network.join(", ")
                : "None"}
            </dd>
            {data.privateFiles && (
              <>
                <dt className="text-muted-foreground">App data</dt>
                <dd>{PRIVATE_FILES[data.privateFiles]}</dd>
              </>
            )}
          </dl>
          <h3 className="mt-4 font-medium text-xs">Requests</h3>
          {data.requests.length === 0 ? (
            <p className="mt-1 text-muted-foreground text-xs">
              This version requests no access.
            </p>
          ) : (
            <ul aria-label="Requests" className="mt-2 flex flex-col gap-2">
              {data.requests.map((request) => (
                <RequestItem
                  approve={onApprove}
                  busy={busy}
                  key={request.capability}
                  request={request}
                />
              ))}
            </ul>
          )}
          <h3 className="mt-4 font-medium text-xs">Grants</h3>
          {data.grants.length === 0 ? (
            <p className="mt-1 text-muted-foreground text-xs">
              Nothing is approved.
            </p>
          ) : (
            <ul aria-label="Grants" className="mt-1">
              {data.grants.map((grant) => (
                <GrantItem
                  busy={busy}
                  grant={grant}
                  key={grant.capability}
                  revoke={onRevoke}
                />
              ))}
            </ul>
          )}
          <h3 className="mt-4 font-medium text-xs">Restrictions</h3>
          {data.restrictions.length === 0 ? (
            <p className="mt-1 text-muted-foreground text-xs">
              No active restrictions.
            </p>
          ) : (
            <ul aria-label="Restrictions" className="mt-1">
              {data.restrictions.map((restriction) => (
                <RestrictionItem
                  busy={busy}
                  key={restriction.id}
                  lift={onLift}
                  restriction={restriction}
                />
              ))}
            </ul>
          )}
          <RestrictionForm
            busy={busy}
            onSubmit={onRestrict}
            suggestions={suggestions}
          />
        </>
      )}
      {error && (
        <p className="mt-3 text-destructive text-xs" role="alert">
          {error.message}
        </p>
      )}
    </section>
  );
}
