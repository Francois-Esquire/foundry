import { ApprovalCard } from "./approval-card";
import {
  type ApprovalsContextValue,
  useApprovalsController,
  useOptionalApprovals,
} from "./approvals";

function ApprovalPromptView({
  approvals,
}: {
  readonly approvals: ApprovalsContextValue;
}) {
  const pending = approvals.undockedPending;
  const [active] = pending;
  if (!active) {
    return null;
  }

  return (
    <ApprovalCard
      active={active}
      busy={approvals.resolvingGrantId === active.grantId}
      className="fixed right-4 bottom-4 z-50 w-[26rem] max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-card p-4 text-card-foreground shadow-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
      error={approvals.errorFor(active.grantId)}
      onResolve={approvals.resolve}
      total={pending.length}
    />
  );
}

function StandaloneApprovalPrompt() {
  const approvals = useApprovalsController();
  return <ApprovalPromptView approvals={approvals} />;
}

export function ApprovalPrompt() {
  const shared = useOptionalApprovals();
  if (shared === null) {
    return <StandaloneApprovalPrompt />;
  }
  return <ApprovalPromptView approvals={shared} />;
}
