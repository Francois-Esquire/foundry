import { ShieldAlertIcon } from "lucide-react";
import { useCallback, useState } from "react";
import { worksApi } from "~/app/api/client";
import { Button } from "~/app/components/button";
import { useReducedStream } from "~/app/hooks/use-reduced-stream";
import type { ApprovalDecision, ApprovalSnapshot } from "~/shared/approvals";

function openApprovals(signal: AbortSignal) {
  return worksApi().approvals.watch.call(undefined, { signal });
}

function reduceApprovals(
  _previous: ApprovalSnapshot | null,
  snapshot: ApprovalSnapshot
): ApprovalSnapshot {
  return snapshot;
}

const DECISION_ACTIONS: readonly {
  readonly decision: ApprovalDecision;
  readonly label: string;
  readonly variant: "default" | "destructive" | "outline" | "secondary";
}[] = [
  { decision: "deny", label: "Deny", variant: "destructive" },
  { decision: "once", label: "Allow once", variant: "outline" },
  { decision: "session", label: "Allow for session", variant: "secondary" },
  { decision: "always", label: "Always allow", variant: "default" },
];

function ApprovalDecisionButton(props: {
  readonly busy: boolean;
  readonly decision: ApprovalDecision;
  readonly grantId: string;
  readonly label: string;
  readonly onResolve: (grantId: string, decision: ApprovalDecision) => void;
  readonly variant: "default" | "destructive" | "outline" | "secondary";
}) {
  const { busy, decision, grantId, label, onResolve, variant } = props;
  const handleClick = useCallback(() => {
    onResolve(grantId, decision);
  }, [decision, grantId, onResolve]);
  return (
    <Button disabled={busy} onClick={handleClick} size="xs" variant={variant}>
      {label}
    </Button>
  );
}

export function ApprovalPrompt() {
  const { state: snapshot } = useReducedStream({
    initial: null,
    open: openApprovals,
    reduce: reduceApprovals,
  });
  const [pendingGrantId, setPendingGrantId] = useState<string | null>(null);
  const [error, setError] = useState<{
    readonly grantId: string;
    readonly message: string;
  } | null>(null);

  const active = snapshot?.pending[0];
  const total = snapshot?.pending.length ?? 0;

  const resolve = useCallback(
    async (grantId: string, decision: ApprovalDecision) => {
      setPendingGrantId(grantId);
      setError(null);
      try {
        await worksApi().approvals.resolve.call({ decision, grantId });
      } catch (caught: unknown) {
        setError({
          grantId,
          message:
            caught instanceof Error
              ? caught.message
              : "Could not resolve approval request",
        });
        setPendingGrantId((current) => (current === grantId ? null : current));
      }
    },
    []
  );

  if (!active) {
    return null;
  }

  const activeError =
    error !== null && error.grantId === active.grantId ? error.message : null;
  const busy = pendingGrantId === active.grantId;

  return (
    <section
      aria-label="Capability approval request"
      className="fixed right-4 bottom-4 z-50 w-[26rem] max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-card p-4 text-card-foreground shadow-lg"
    >
      <div aria-live="polite" className="sr-only">
        {active.moduleName} requests permission for {active.capability}@
        {active.version}
      </div>
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <ShieldAlertIcon className="size-4 shrink-0 text-amber-500" />
          <h2 className="font-semibold text-sm">
            {active.moduleName} requests permission
          </h2>
        </div>
        {total > 1 && (
          <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
            1 of {total}
          </span>
        )}
      </div>

      <div className="mt-2 space-y-1.5 text-xs">
        <div className="font-mono text-foreground">
          {active.capability}@{active.version}
        </div>
        {active.reason && (
          <p className="text-muted-foreground">{active.reason}</p>
        )}
        {activeError && (
          <p className="text-destructive" role="alert">
            {activeError}
          </p>
        )}
      </div>

      <div className="mt-3 flex flex-wrap justify-end gap-1.5">
        {DECISION_ACTIONS.map((action) => (
          <ApprovalDecisionButton
            busy={busy}
            decision={action.decision}
            grantId={active.grantId}
            key={action.decision}
            label={action.label}
            onResolve={resolve}
            variant={action.variant}
          />
        ))}
      </div>
    </section>
  );
}
