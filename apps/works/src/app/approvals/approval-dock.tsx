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
    return () => {
      if (previous?.isConnected) {
        previous.focus();
      }
    };
  }, [hasActive]);

  const activeGrantId = active?.grantId;
  useEffect(() => {
    if (activeGrantId) {
      dockRef.current?.focus();
    }
  }, [activeGrantId]);

  if (!(approvals && active)) {
    return null;
  }

  return (
    <div
      className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex justify-center p-4"
      data-testid="approval-dock"
    >
      <ApprovalCard
        active={active}
        busy={approvals.resolvingGrantId === active.grantId}
        cardRef={dockRef}
        className="pointer-events-auto w-full max-w-[min(720px,calc(100%-2rem))] rounded-2xl border border-border bg-card p-4 text-card-foreground shadow-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
        error={approvals.errorFor(active.grantId)}
        key={active.grantId}
        onResolve={approvals.resolve}
        total={pending.length}
      />
    </div>
  );
}
