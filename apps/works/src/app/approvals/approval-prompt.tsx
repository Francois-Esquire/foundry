import { ApprovalCard } from "./approval-card";
import { useOptionalApprovals } from "./approvals";

export function ApprovalPrompt({
  armDelayMs,
}: {
  readonly armDelayMs?: number;
}) {
  const approvals = useOptionalApprovals();
  if (approvals === null || approvals.hasActiveDockedApproval) {
    return null;
  }
  const pending = approvals.undockedPending;
  const [active] = pending;
  if (!active) {
    return null;
  }

  return (
    <ApprovalCard
      active={active}
      armDelayMs={armDelayMs}
      busy={approvals.resolvingGrantId === active.grantId}
      className="fixed right-4 bottom-4 z-50 w-[26rem] max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-card p-4 text-card-foreground shadow-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
      error={approvals.errorFor(active.grantId)}
      onResolve={approvals.resolve}
      total={pending.length}
    />
  );
}
