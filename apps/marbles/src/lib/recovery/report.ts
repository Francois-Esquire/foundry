export type RecoveryStepName =
  | "processes"
  | "containers"
  | "runs"
  | "activities"
  | "artifacts";

export interface RecoveryStep {
  readonly detail: string;
  readonly outcome: "done" | "failed" | "skipped";
  readonly step: RecoveryStepName;
}

export interface RecoveryReport {
  readonly at: string;
  readonly steps: readonly RecoveryStep[];
}
