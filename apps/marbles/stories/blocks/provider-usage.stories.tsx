import { defineStories, story } from "textbook-sh";
import {
  ModelPricesPanel,
  ProviderAccountDetail,
  ProviderAccountsPanel,
} from "~/components/blocks/provider-usage";
import type { ProviderUsageReport } from "~/model/provider-usage";
import {
  modelPriceRows,
  providerAccountDetail,
  providerAccountRow,
} from "~/tui/state/provider-usage";
import { DashboardView } from "~/tui/views/dashboard";
import { dashboardSnapshot } from "../fixtures/snapshot";
import { ignore, renderFrame } from "../frame";

const sampleReport: ProviderUsageReport = {
  accounts: [
    {
      at: "2026-12-01T12:00:00.000Z",
      billing: "allowance",
      consumption: {
        cachedInputTokens: 420_000,
        cacheWriteTokens: 50_000,
        chargeBasis: "notional",
        chargeUsd: 38.2,
        inputTokens: 1_200_000,
        outputTokens: 180_000,
        reasoningTokens: 45_000,
        since: "2026-11-24T12:00:00.000Z",
        totalTokens: 1_850_000,
      },
      hourly: {
        durationMs: 18_000_000,
        exhausted: false,
        remainingPercent: 58,
        resetsInMs: 8_040_000,
        span: "hourly",
        usedPercent: 42,
      },
      identity: {
        email: "dev@foundry.sh",
        id: "dev@foundry.sh",
        plan: "max",
      },
      modelWindows: [
        {
          durationMs: 604_800_000,
          exhausted: false,
          model: "Opus",
          remainingPercent: 5,
          resetsInMs: 259_200_000,
          span: "weekly",
          usedPercent: 95,
        },
      ],
      name: "claude-code",
      provider: "anthropic",
      spendCap: {
        capUsd: 50,
        exhausted: false,
        remainingUsd: 31.6,
        share: 0.632,
        usedUsd: 18.4,
      },
      weekly: {
        durationMs: 604_800_000,
        exhausted: false,
        remainingPercent: 26,
        resetsInMs: 273_600_000,
        span: "weekly",
        usedPercent: 74,
      },
    },
    {
      at: "2026-12-01T12:00:00.000Z",
      billing: "allowance",
      credits: { exhausted: false, remaining: 120 },
      identity: { id: "acct-codex", plan: "pro" },
      modelWindows: [],
      name: "codex",
      provider: "openai",
      weekly: {
        durationMs: 604_800_000,
        exhausted: true,
        remainingPercent: 0,
        resetsInMs: 432_000_000,
        span: "weekly",
        usedPercent: 100,
      },
    },
    {
      at: "2026-12-01T12:00:00.000Z",
      billing: "metered",
      modelWindows: [],
      name: "vercel",
      unsupported: "API key has no reported limits.",
    },
    {
      at: "2026-12-01T12:00:00.000Z",
      modelWindows: [],
      name: "pi",
      unsupported: "This provider does not report account limits.",
    },
  ],
  fetchedAt: Date.now() - 18_000,
  prices: [
    {
      cachedInputPer1M: 0.3,
      cacheWritePer1M: 3.75,
      inputPer1M: 3,
      label: "Claude Sonnet 4",
      maxInputTokens: 200_000,
      modelId: "claude-sonnet-4",
      outputPer1M: 15,
      provider: "claude-code",
    },
    {
      cachedInputPer1M: 1.5,
      cacheWritePer1M: 18.75,
      inputPer1M: 15,
      label: "Claude Opus 4",
      maxInputTokens: 200_000,
      modelId: "claude-opus-4",
      outputPer1M: 75,
      provider: "claude-code",
    },
    {
      cachedInputPer1M: 0.13,
      inputPer1M: 1.25,
      label: "GPT-5",
      maxInputTokens: 400_000,
      modelId: "gpt-5",
      outputPer1M: 10,
      provider: "codex",
    },
    {
      inputPer1M: 0.25,
      label: "GPT-5 mini",
      maxInputTokens: 272_000,
      modelId: "gpt-5-mini",
      outputPer1M: 2,
      provider: "codex",
    },
    {
      cachedInputPer1M: 0.31,
      inputPer1M: 1.25,
      label: "Gemini 2.5 Pro",
      maxInputTokens: 1_000_000,
      modelId: "gemini-2.5-pro",
      outputPer1M: 10,
      provider: "pi",
    },
  ],
};

const accountRows = sampleReport.accounts.map((account) =>
  providerAccountRow(account)
);
const claudeDetail = sampleReport.accounts[0]
  ? providerAccountDetail(sampleReport.accounts[0])
  : undefined;
const priceRows = modelPriceRows(sampleReport.prices);
const loadSampleReport = () => Promise.resolve(sampleReport);

export default defineStories({
  component: "ProviderAccountsPanel, ProviderAccountDetail, ModelPricesPanel",
  description:
    "Provider accounts, hourly and weekly allowance windows, spend caps, credits, and model list prices.",
  title: "Blocks/ProviderUsage",
});

export const AccountsTable = story({
  description:
    "Wide provider accounts & limits table with hourly/weekly progress bars and status.",
  name: "Accounts table",
  render: (renderer) =>
    renderFrame(
      renderer,
      <ProviderAccountsPanel
        active
        onSelect={ignore}
        rows={accountRows}
        selectedId="claude-code"
        wide
      />,
      { height: 12, width: 78 }
    ),
});

export const AccountDetail = story({
  description:
    "Selected account detail pane with identity, windows, per-model limits, spend cap, and consumption.",
  name: "Account detail",
  render: (renderer) =>
    renderFrame(renderer, <ProviderAccountDetail detail={claudeDetail} />, {
      height: 20,
      width: 56,
    }),
});

export const ModelPrices = story({
  description: "Model list prices table in USD per 1M tokens.",
  name: "Model prices",
  render: (renderer) =>
    renderFrame(renderer, <ModelPricesPanel active rows={priceRows} wide />, {
      height: 12,
      width: 96,
    }),
});

export const InteractiveDashboard = story({
  description:
    "Full DashboardView with the Usage tab wired to sample provider usage and prices (press Shift+U).",
  name: "Dashboard (press Shift+U)",
  render: (renderer) =>
    renderFrame(
      renderer,
      <DashboardView
        onClose={ignore}
        onProviderUsage={loadSampleReport}
        snapshot={dashboardSnapshot}
      />,
      { height: 28, width: 120 }
    ),
});
