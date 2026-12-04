import { useEffect, useRef } from "react";
import { ApprovalCard } from "./approval-card";
import { useOptionalApprovals } from "./approvals";

export function ApprovalDock({ moduleId }: { readonly moduleId: string }) {
  const approvals = useOptionalApprovals();
  const registerDock = approvals?.registerDock;
  const dockRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!(registerDock && moduleId)) {
      return;
    }
    return registerDock(moduleId);
  }, [moduleId, registerDock]);

  const pending = approvals && moduleId ? approvals.pendingFor(moduleId) : [];
  const [active] = pending;
  const hasActive = active !== undefined;

  useEffect(() => {
    if (!hasActive) {
      return;
    }
    const currentFocus = document.activeElement;
    const previous = currentFocus instanceof HTMLElement ? currentFocus : null;
    dockRef.current?.focus();
    return () => {
      if (previous?.isConnected) {
        previous.focus();
      }
    };
  }, [hasActive]);

  if (!(approvals && active)) {
    return null;
  }

  return (
    <div
      className="shrink-0 border-border/60 border-t bg-background/95 px-4 py-3"
      data-testid="approval-dock"
    >
      <ApprovalCard
        active={active}
        busy={approvals.resolvingGrantId === active.grantId}
        cardRef={dockRef}
        className="mx-auto w-full max-w-[min(720px,calc(100%-32px))] rounded-2xl border border-border bg-card p-4 text-card-foreground shadow-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
        error={approvals.errorFor(active.grantId)}
        onResolve={approvals.resolve}
        total={pending.length}
      />
    </div>
  );
}
