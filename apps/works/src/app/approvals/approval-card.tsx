import { ShieldAlertIcon } from "lucide-react";
import {
  type PointerEvent,
  type Ref,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Button } from "~/app/components/button";
import type { ApprovalDecision, PendingApprovalView } from "~/shared/approvals";

const DEFAULT_ARM_DELAY_MS = 650;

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
  readonly armed: boolean;
  readonly busy: boolean;
  readonly decision: ApprovalDecision;
  readonly grantId: string;
  readonly label: string;
  readonly onKeyboardBlur: () => void;
  readonly onKeyboardFocus: () => void;
  readonly onResolve: (grantId: string, decision: ApprovalDecision) => void;
  readonly variant: "default" | "destructive" | "outline" | "secondary";
}) {
  const {
    armed,
    busy,
    decision,
    grantId,
    label,
    onKeyboardBlur,
    onKeyboardFocus,
    onResolve,
    variant,
  } = props;

  const handleClick = useCallback(() => {
    if (!armed || busy) {
      return;
    }
    onResolve(grantId, decision);
  }, [armed, busy, decision, grantId, onResolve]);

  return (
    <Button
      aria-disabled={!armed || busy}
      disabled={busy}
      onBlur={onKeyboardBlur}
      onClick={handleClick}
      onFocus={onKeyboardFocus}
      size="xs"
      variant={variant}
    >
      {label}
    </Button>
  );
}

export interface ApprovalCardProps {
  readonly active: PendingApprovalView;
  readonly ariaLabel?: string;
  readonly armDelayMs?: number;
  readonly busy: boolean;
  readonly cardRef?: Ref<HTMLElement>;
  readonly className: string;
  readonly error: string | null;
  readonly onResolve: (grantId: string, decision: ApprovalDecision) => void;
  readonly total: number;
}

export function ApprovalCard({
  active,
  ariaLabel = "Capability approval request",
  armDelayMs = DEFAULT_ARM_DELAY_MS,
  busy,
  cardRef,
  className,
  error,
  onResolve,
  total,
}: ApprovalCardProps) {
  const [dwellGrantId, setDwellGrantId] = useState<string | null>(null);
  const [armedGrantId, setArmedGrantId] = useState<string | null>(null);
  const activePointersRef = useRef<Set<number>>(new Set());
  const keyboardFocusedGrantRef = useRef<string | null>(null);
  const dwellReady = dwellGrantId === active.grantId;
  const armed = armedGrantId === active.grantId;

  useEffect(() => {
    activePointersRef.current.clear();
    setArmedGrantId((current) => (current === active.grantId ? null : current));
    if (armDelayMs <= 0) {
      setDwellGrantId(active.grantId);
      return;
    }
    const timer = setTimeout(() => {
      setDwellGrantId(active.grantId);
      if (keyboardFocusedGrantRef.current === active.grantId) {
        setArmedGrantId(active.grantId);
      }
    }, armDelayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [active.grantId, armDelayMs]);

  const handlePointerArm = useCallback(() => {
    if (dwellReady) {
      setArmedGrantId(active.grantId);
    }
  }, [active.grantId, dwellReady]);

  const handlePointerDownCapture = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      activePointersRef.current.add(event.pointerId);
    },
    []
  );

  const handlePointerReleaseCapture = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      activePointersRef.current.delete(event.pointerId);
    },
    []
  );

  const handleBlurCapture = useCallback(() => {
    activePointersRef.current.clear();
  }, []);

  const handleKeyboardBlur = useCallback(() => {
    keyboardFocusedGrantRef.current = null;
  }, []);

  const handleKeyboardFocus = useCallback(() => {
    if (activePointersRef.current.size === 0) {
      keyboardFocusedGrantRef.current = active.grantId;
      if (dwellReady) {
        setArmedGrantId(active.grantId);
      }
    }
  }, [active.grantId, dwellReady]);

  return (
    <section
      aria-label={ariaLabel}
      className={className}
      data-armed={armed ? "true" : "false"}
      onBlurCapture={handleBlurCapture}
      onPointerCancelCapture={handlePointerReleaseCapture}
      onPointerDownCapture={handlePointerDownCapture}
      onPointerEnter={handlePointerArm}
      onPointerMove={handlePointerArm}
      onPointerUpCapture={handlePointerReleaseCapture}
      ref={cardRef}
      tabIndex={-1}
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
        {error && (
          <p className="text-destructive" role="alert">
            {error}
          </p>
        )}
      </div>

      <div className="mt-3 flex flex-wrap justify-end gap-1.5">
        {DECISION_ACTIONS.map((action) => (
          <ApprovalDecisionButton
            armed={armed}
            busy={busy}
            decision={action.decision}
            grantId={active.grantId}
            key={action.decision}
            label={action.label}
            onKeyboardBlur={handleKeyboardBlur}
            onKeyboardFocus={handleKeyboardFocus}
            onResolve={onResolve}
            variant={action.variant}
          />
        ))}
      </div>
    </section>
  );
}
