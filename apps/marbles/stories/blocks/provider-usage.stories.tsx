import { defineStories, story } from "textbook-sh";
import {
  ModelPricesPanel,
  ProviderAccountDetail,
  ProviderAccountsPanel,
} from "~/components/blocks/provider-usage";
import { PAGE_ORDER } from "~/tui/state/control-room/pages";
import {
  modelPriceRows,
  providerAccountDetail,
  providerAccountRow,
} from "~/tui/state/provider-usage";
import { DashboardView } from "~/tui/views/dashboard";
import { sampleReport } from "../fixtures/provider-usage";
import { dashboardSnapshot } from "../fixtures/snapshot";
import { ignore, renderFrame } from "../frame";
import { ReplayKeys } from "../views/replay-keys";

const accountRows = sampleReport.accounts.map((account) =>
  providerAccountRow(account)
);
const claudeDetail = sampleReport.accounts[0]
  ? providerAccountDetail(sampleReport.accounts[0])
  : undefined;
const priceRows = modelPriceRows(sampleReport.prices);
const loadSampleReport = () => Promise.resolve(sampleReport);
const menu = { ctrl: true, name: "k", sequence: "\u000b" };
const openAccountsKeys = [
  menu,
  ...PAGE_ORDER.slice(0, PAGE_ORDER.indexOf("accounts")).map(() => "down"),
  "enter",
];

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
    "Full DashboardView navigated to Accounts & limits via Ctrl+K, wired to sample provider usage and prices.",
  name: "Accounts & limits view",
  render: (renderer) =>
    renderFrame(
      renderer,
      <ReplayKeys
        replay={{ keys: openAccountsKeys, shows: "Provider Accounts" }}
      >
        <DashboardView
          onClose={ignore}
          onProviderUsage={loadSampleReport}
          snapshot={dashboardSnapshot}
          viewportHeight={28}
          viewportWidth={120}
        />
      </ReplayKeys>,
      { height: 28, padded: false, width: 120 }
    ),
});
