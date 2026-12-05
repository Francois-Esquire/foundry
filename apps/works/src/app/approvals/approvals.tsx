import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { worksApi } from "~/app/api/client";
import { useReducedStream } from "~/app/hooks/use-reduced-stream";
import type {
  ApprovalDecision,
  ApprovalSnapshot,
  PendingApprovalView,
} from "~/shared/approvals";

const EMPTY_PENDING: readonly PendingApprovalView[] = [];

function openApprovals(signal: AbortSignal) {
  return worksApi().approvals.watch.call(undefined, { signal });
}

function reduceApprovals(
  _previous: ApprovalSnapshot | null,
  snapshot: ApprovalSnapshot
): ApprovalSnapshot {
  return snapshot;
}

export interface ApprovalsContextValue {
  errorFor(grantId: string): string | null;
  readonly hasActiveDockedApproval: boolean;
  readonly pending: readonly PendingApprovalView[];
  pendingFor(moduleId: string): readonly PendingApprovalView[];
  registerDock(moduleId: string): () => void;
  resolve(grantId: string, decision: ApprovalDecision): Promise<void>;
  readonly resolvingGrantId: string | null;
  readonly undockedPending: readonly PendingApprovalView[];
}

const ApprovalsContext = createContext<ApprovalsContextValue | null>(null);

function useApprovalsController(): ApprovalsContextValue {
  const { state: snapshot } = useReducedStream({
    initial: null,
    open: openApprovals,
    reduce: reduceApprovals,
  });
  const [resolvingGrantId, setResolvingGrantId] = useState<string | null>(null);
  const [error, setError] = useState<{
    readonly grantId: string;
    readonly message: string;
  } | null>(null);
  const [docked, setDocked] = useState<ReadonlyMap<symbol, string>>(
    () => new Map()
  );

  const pending = snapshot?.pending ?? EMPTY_PENDING;

  const dockedModuleIds = useMemo(() => new Set(docked.values()), [docked]);

  const registerDock = useCallback((moduleId: string) => {
    const token = Symbol("approval-dock");
    setDocked((previous) => {
      const next = new Map(previous);
      next.set(token, moduleId);
      return next;
    });
    return () => {
      setDocked((previous) => {
        if (!previous.has(token)) {
          return previous;
        }
        const next = new Map(previous);
        next.delete(token);
        return next;
      });
    };
  }, []);

  const pendingFor = useCallback(
    (moduleId: string): readonly PendingApprovalView[] =>
      pending.filter((item) => item.moduleId === moduleId),
    [pending]
  );

  const hasActiveDockedApproval = useMemo(
    () => pending.some((item) => dockedModuleIds.has(item.moduleId)),
    [dockedModuleIds, pending]
  );

  const undockedPending = useMemo(
    () => pending.filter((item) => !dockedModuleIds.has(item.moduleId)),
    [dockedModuleIds, pending]
  );

  const resolve = useCallback(
    async (grantId: string, decision: ApprovalDecision) => {
      setResolvingGrantId(grantId);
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
        setResolvingGrantId((current) =>
          current === grantId ? null : current
        );
      }
    },
    []
  );

  useEffect(() => {
    setResolvingGrantId((current) =>
      pending.some((item) => item.grantId === current) ? current : null
    );
  }, [pending]);

  const errorFor = useCallback(
    (grantId: string) =>
      error !== null && error.grantId === grantId ? error.message : null,
    [error]
  );

  return useMemo(
    () => ({
      errorFor,
      hasActiveDockedApproval,
      pending,
      pendingFor,
      registerDock,
      resolve,
      resolvingGrantId,
      undockedPending,
    }),
    [
      errorFor,
      hasActiveDockedApproval,
      pending,
      pendingFor,
      registerDock,
      resolve,
      resolvingGrantId,
      undockedPending,
    ]
  );
}

export function ApprovalsProvider({ children }: { children: ReactNode }) {
  const controller = useApprovalsController();
  return (
    <ApprovalsContext.Provider value={controller}>
      {children}
    </ApprovalsContext.Provider>
  );
}

export function useOptionalApprovals(): ApprovalsContextValue | null {
  return useContext(ApprovalsContext);
}
