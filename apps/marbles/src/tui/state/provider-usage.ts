import type {
  AccountUsageSnapshot,
  AccountWindowSnapshot,
  ModelListPrice,
} from "~/model/provider-usage";

export type UsageTone = "ok" | "warn" | "danger" | "muted";
export type ProviderUsageSubTab = "accounts" | "prices";

export interface WindowCellView {
  readonly bar: string;
  readonly label: string;
  readonly percent: number;
  readonly reset?: string;
  readonly tone: UsageTone;
}

export interface ProviderAccountRowView {
  readonly billing?: string;
  readonly hourly?: WindowCellView;
  readonly id: string;
  readonly name: string;
  readonly plan?: string;
  readonly provider?: string;
  readonly spend: string;
  readonly status: string;
  readonly statusTone: UsageTone;
  readonly weekly?: WindowCellView;
}

interface DetailField {
  readonly key: string;
  readonly tone?: UsageTone;
  readonly value: string;
}

export interface ProviderAccountDetailView {
  readonly consumption: readonly DetailField[];
  readonly identity: readonly DetailField[];
  readonly limits: readonly DetailField[];
  readonly modelWindows: readonly {
    readonly label: string;
    readonly window: WindowCellView;
  }[];
  readonly name: string;
  readonly notes: readonly {
    readonly text: string;
    readonly tone: UsageTone;
  }[];
}

export interface ModelPriceRowView {
  readonly cacheRead: string;
  readonly cacheWrite: string;
  readonly context: string;
  readonly id: string;
  readonly input: string;
  readonly label: string;
  readonly modelId: string;
  readonly output: string;
  readonly provider: string;
}

const WARN_PERCENT = 70;
const DANGER_PERCENT = 90;
const BAR_WIDTH = 10;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const THOUSAND = 1000;
const MILLION = 1_000_000;

function utilizationTone(usedPercent: number, exhausted: boolean): UsageTone {
  if (exhausted || usedPercent >= DANGER_PERCENT) {
    return "danger";
  }
  if (usedPercent >= WARN_PERCENT) {
    return "warn";
  }
  return "ok";
}

function progressBar(percent: number, width = BAR_WIDTH): string {
  const clamped = Math.min(100, Math.max(0, percent));
  const filled =
    clamped > 0 ? Math.max(1, Math.round((clamped / 100) * width)) : 0;
  return `${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}`;
}

function formatPercent(percent: number): string {
  const rounded = Math.round(Math.min(100, Math.max(0, percent)));
  return `${String(rounded)}%`;
}

export function formatDurationMs(ms: number): string {
  if (ms <= 0) {
    return "now";
  }
  const days = Math.floor(ms / DAY_MS);
  const hours = Math.floor((ms % DAY_MS) / HOUR_MS);
  const minutes = Math.floor((ms % HOUR_MS) / MINUTE_MS);
  if (days > 0) {
    return hours > 0
      ? `${String(days)}d ${String(hours)}h`
      : `${String(days)}d`;
  }
  if (hours > 0) {
    return minutes > 0
      ? `${String(hours)}h ${String(minutes)}m`
      : `${String(hours)}h`;
  }
  return `${String(Math.max(1, minutes))}m`;
}

export function formatAge(fetchedAt: number, now = Date.now()): string {
  const delta = Math.max(0, now - fetchedAt);
  const seconds = Math.floor(delta / 1000);
  if (seconds < 5) {
    return "just now";
  }
  if (seconds < 60) {
    return `${String(seconds)}s ago`;
  }
  return `${formatDurationMs(delta)} ago`;
}

function formatUsd(amount: number): string {
  if (amount > 0 && amount < 0.01) {
    return `$${amount.toFixed(4)}`;
  }
  return `$${amount.toFixed(2)}`;
}

function formatPricePer1M(amount: number | undefined): string {
  if (amount === undefined) {
    return "—";
  }
  if (amount === 0) {
    return "$0";
  }
  return amount < 1 ? `$${amount.toFixed(2)}` : `$${amount.toFixed(2)}`;
}

export function formatTokenCount(count: number): string {
  if (count >= MILLION) {
    return `${(count / MILLION).toFixed(1)}M`;
  }
  if (count >= THOUSAND) {
    return `${(count / THOUSAND).toFixed(1)}k`;
  }
  return String(count);
}

export function formatContextWindow(tokens: number | undefined): string {
  if (tokens === undefined || tokens <= 0) {
    return "—";
  }
  if (tokens >= MILLION) {
    const value = tokens / MILLION;
    return Number.isInteger(value)
      ? `${String(value)}M`
      : `${value.toFixed(1)}M`;
  }
  return `${String(Math.round(tokens / THOUSAND))}k`;
}

function windowCell(
  window: AccountWindowSnapshot,
  barWidth = 6
): WindowCellView {
  const tone = utilizationTone(window.usedPercent, window.exhausted);
  const reset =
    window.resetsInMs === undefined
      ? undefined
      : formatDurationMs(window.resetsInMs);
  return {
    bar: progressBar(window.usedPercent, barWidth),
    label: formatPercent(window.usedPercent),
    percent: window.usedPercent,
    ...(reset === undefined ? {} : { reset }),
    tone,
  };
}

function spendSummary(account: AccountUsageSnapshot): string {
  const parts: string[] = [];
  if (account.spendCap) {
    parts.push(
      `${formatUsd(account.spendCap.usedUsd)} / ${formatUsd(account.spendCap.capUsd)}`
    );
  }
  if (account.balance) {
    parts.push(`${formatUsd(account.balance.remainingUsd)} left`);
  }
  if (account.credits) {
    parts.push(`${String(account.credits.remaining)} cr`);
  }
  if (account.consumption?.chargeUsd !== undefined) {
    const prefix = account.consumption.chargeBasis === "notional" ? "~" : "";
    parts.push(`${prefix}${formatUsd(account.consumption.chargeUsd)}`);
  } else if (account.consumption?.chargeCredits !== undefined) {
    parts.push(`${String(account.consumption.chargeCredits)} cr used`);
  }
  return parts.length > 0 ? parts.join(" · ") : "—";
}

function accountStatus(account: AccountUsageSnapshot): {
  readonly status: string;
  readonly tone: UsageTone;
} {
  if (account.failed !== undefined) {
    return { status: "failed", tone: "danger" };
  }
  if (account.unsupported !== undefined) {
    return { status: account.billing ?? "untracked", tone: "muted" };
  }
  const limits = [
    account.hourly,
    account.weekly,
    account.monthly,
    ...account.modelWindows,
  ];
  if (
    limits.some((limit) => limit?.exhausted) ||
    account.spendCap?.exhausted ||
    account.balance?.exhausted ||
    account.credits?.exhausted
  ) {
    return { status: "exhausted", tone: "danger" };
  }
  if (
    limits.some(
      (limit) => limit !== undefined && limit.usedPercent >= WARN_PERCENT
    )
  ) {
    return { status: "high", tone: "warn" };
  }
  return { status: "ok", tone: "ok" };
}

export function providerAccountRow(
  account: AccountUsageSnapshot
): ProviderAccountRowView {
  const { status, tone } = accountStatus(account);
  return {
    ...(account.billing === undefined ? {} : { billing: account.billing }),
    ...(account.hourly === undefined
      ? {}
      : { hourly: windowCell(account.hourly) }),
    id: account.name,
    name: account.name,
    ...(account.identity?.plan === undefined
      ? {}
      : { plan: account.identity.plan }),
    ...(account.provider === undefined ? {} : { provider: account.provider }),
    spend: spendSummary(account),
    status,
    statusTone: tone,
    ...(account.weekly === undefined
      ? {}
      : { weekly: windowCell(account.weekly) }),
  };
}

function windowDetailValue(window: AccountWindowSnapshot): string {
  const reset =
    window.resetsInMs === undefined
      ? ""
      : ` · resets in ${formatDurationMs(window.resetsInMs)}`;
  return `${progressBar(window.usedPercent)} ${formatPercent(window.usedPercent)} used (${formatPercent(window.remainingPercent)} left)${reset}`;
}

function identityFields(account: AccountUsageSnapshot): readonly DetailField[] {
  return [
    ...(account.provider === undefined
      ? []
      : [{ key: "Provider", value: account.provider }]),
    ...(account.identity?.plan === undefined
      ? []
      : [{ key: "Plan", value: account.identity.plan }]),
    ...(account.identity?.email === undefined
      ? []
      : [{ key: "Email", value: account.identity.email }]),
    ...(account.billing === undefined
      ? []
      : [{ key: "Billing", value: account.billing }]),
  ];
}

function windowLimitField(
  key: string,
  window: AccountWindowSnapshot | undefined
): DetailField | undefined {
  if (!window) {
    return undefined;
  }
  return {
    key,
    tone: utilizationTone(window.usedPercent, window.exhausted),
    value: windowDetailValue(window),
  };
}

function limitFields(account: AccountUsageSnapshot): readonly DetailField[] {
  const fields: DetailField[] = [
    windowLimitField("Hourly", account.hourly),
    windowLimitField("Weekly", account.weekly),
    windowLimitField("Monthly", account.monthly),
  ].filter((item): item is DetailField => item !== undefined);

  if (account.spendCap) {
    const { capUsd, exhausted, remainingUsd, resetsInMs, usedUsd } =
      account.spendCap;
    const reset =
      resetsInMs === undefined
        ? ""
        : ` · resets in ${formatDurationMs(resetsInMs)}`;
    fields.push({
      key: "Spend cap",
      tone: exhausted ? "danger" : "ok",
      value: `${formatUsd(usedUsd)} / ${formatUsd(capUsd)} (${formatUsd(remainingUsd)} left)${reset}`,
    });
  }
  if (account.balance) {
    fields.push({
      key: "Balance",
      tone: account.balance.exhausted ? "danger" : "ok",
      value: `${formatUsd(account.balance.remainingUsd)} remaining`,
    });
  }
  if (account.credits) {
    fields.push({
      key: "Credits",
      tone: account.credits.exhausted ? "danger" : "ok",
      value: `${String(account.credits.remaining)} remaining`,
    });
  }
  return fields;
}

function consumptionFields(
  account: AccountUsageSnapshot
): readonly DetailField[] {
  const c = account.consumption;
  if (!c) {
    return [];
  }
  const fields: DetailField[] = [
    {
      key: "Tokens",
      value: `${formatTokenCount(c.totalTokens)} (${formatTokenCount(c.inputTokens)} in · ${formatTokenCount(c.outputTokens)} out)`,
    },
  ];
  if (c.cachedInputTokens > 0 || c.cacheWriteTokens > 0) {
    fields.push({
      key: "Cache",
      value: `${formatTokenCount(c.cachedInputTokens)} read · ${formatTokenCount(c.cacheWriteTokens)} write`,
    });
  }
  if (c.reasoningTokens > 0) {
    fields.push({
      key: "Reasoning",
      value: `${formatTokenCount(c.reasoningTokens)} tokens`,
    });
  }
  if (c.chargeUsd !== undefined) {
    const basis = c.chargeBasis ? ` (${c.chargeBasis})` : "";
    fields.push({
      key: "Charge",
      value: `${formatUsd(c.chargeUsd)}${basis}`,
    });
  }
  return fields;
}

function noteFields(
  account: AccountUsageSnapshot
): readonly { readonly text: string; readonly tone: UsageTone }[] {
  const notes: { readonly text: string; readonly tone: UsageTone }[] = [];
  if (account.failed !== undefined) {
    notes.push({
      text: `Limits read failed: ${account.failed}`,
      tone: "danger",
    });
  }
  if (account.consumptionFailed !== undefined) {
    notes.push({
      text: `History read failed: ${account.consumptionFailed}`,
      tone: "warn",
    });
  }
  if (account.unsupported !== undefined) {
    notes.push({ text: account.unsupported, tone: "muted" });
  }
  return notes;
}

export function providerAccountDetail(
  account: AccountUsageSnapshot
): ProviderAccountDetailView {
  return {
    consumption: consumptionFields(account),
    identity: identityFields(account),
    limits: limitFields(account),
    modelWindows: account.modelWindows.map((window) => ({
      label: window.model ?? window.span,
      window: windowCell(window),
    })),
    name: account.name,
    notes: noteFields(account),
  };
}

export function modelPriceRows(
  prices: readonly ModelListPrice[],
  query = ""
): readonly ModelPriceRowView[] {
  const needle = query.trim().toLowerCase();
  return prices
    .filter((entry) => {
      if (needle.length === 0) {
        return true;
      }
      return `${entry.provider} ${entry.modelId} ${entry.label}`
        .toLowerCase()
        .includes(needle);
    })
    .map((entry) => ({
      cacheRead: formatPricePer1M(entry.cachedInputPer1M),
      cacheWrite: formatPricePer1M(entry.cacheWritePer1M),
      context: formatContextWindow(entry.maxInputTokens),
      id: `${entry.provider}:${entry.modelId}`,
      input: formatPricePer1M(entry.inputPer1M),
      label: entry.label,
      modelId: entry.modelId,
      output: formatPricePer1M(entry.outputPer1M),
      provider: entry.provider,
    }));
}
