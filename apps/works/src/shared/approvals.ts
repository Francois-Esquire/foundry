export const APPROVAL_DECISIONS = [
  "deny",
  "once",
  "session",
  "always",
] as const;

export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

export interface PendingApprovalView {
  readonly capability: string;
  readonly constraintsDigest: string | null;
  readonly createdAt: string;
  readonly grantId: string;
  readonly installationId: string;
  readonly invocationId: string | null;
  readonly moduleId: string;
  readonly moduleName: string;
  readonly reason: string | null;
  readonly version: number;
}

export interface ApprovalSnapshot {
  readonly pending: readonly PendingApprovalView[];
  readonly revision: number;
}
