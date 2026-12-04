import type { BillingModel, Span } from "@foundry/usage";

interface AccountIdentitySnapshot {
  readonly email?: string;
  readonly id: string;
  readonly plan?: string;
}

export interface AccountWindowSnapshot {
  readonly durationMs: number;
  readonly exhausted: boolean;
  readonly model?: string;
  readonly remainingPercent: number;
  readonly resetsAt?: string;
  readonly resetsInMs?: number;
  readonly span: Span;
  readonly usedPercent: number;
}

export interface AccountSpendCapSnapshot {
  readonly capUsd: number;
  readonly exhausted: boolean;
  readonly remainingUsd: number;
  readonly reportedThrough?: string;
  readonly resetsAt?: string;
  readonly resetsInMs?: number;
  readonly share: number;
  readonly startsAt?: string;
  readonly usedUsd: number;
}

export interface AccountBalanceSnapshot {
  readonly exhausted: boolean;
  readonly remainingUsd: number;
}

export interface AccountCreditBalanceSnapshot {
  readonly exhausted: boolean;
  readonly expiresAt?: string;
  readonly remaining: number;
}

export interface AccountConsumptionSnapshot {
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly chargeBasis?: "reported" | "priced" | "notional";
  readonly chargeCredits?: number;
  readonly chargeUsd?: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly since: string;
  readonly totalTokens: number;
}

export interface AccountUsageSnapshot {
  readonly at: string;
  readonly balance?: AccountBalanceSnapshot;
  readonly billing?: BillingModel;
  readonly consumption?: AccountConsumptionSnapshot;
  readonly consumptionFailed?: string;
  readonly credits?: AccountCreditBalanceSnapshot;
  readonly customWindows?: readonly AccountWindowSnapshot[];
  readonly failed?: string;
  readonly hourly?: AccountWindowSnapshot;
  readonly identity?: AccountIdentitySnapshot;
  readonly modelWindows: readonly AccountWindowSnapshot[];
  readonly monthly?: AccountWindowSnapshot;
  readonly name: string;
  readonly provider?: string;
  readonly spendCap?: AccountSpendCapSnapshot;
  readonly unsupported?: string;
  readonly weekly?: AccountWindowSnapshot;
}

export interface ModelListPrice {
  readonly cachedInputPer1M?: number;
  readonly cacheWritePer1M?: number;
  readonly inputPer1M?: number;
  readonly label: string;
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
  readonly modelId: string;
  readonly outputPer1M?: number;
  readonly provider: string;
  readonly source?: string;
}

export interface ProviderUsageReport {
  readonly accounts: readonly AccountUsageSnapshot[];
  readonly fetchedAt: number;
  readonly prices: readonly ModelListPrice[];
}
