import { useCallback } from "react";
import {
  type ModelPriceRowView,
  ModelPricesPanel,
  ProviderAccountDetail,
  type ProviderAccountDetailView,
  type ProviderAccountRowView,
  ProviderAccountsPanel,
  type ProviderUsageStatus,
  ProviderUsageToolbar,
} from "~/components/blocks/provider-usage";
import { theme } from "~/components/ui/theme";
import type { ProviderUsageState } from "~/tui/hooks/use-provider-usage";
import {
  formatAge,
  modelPriceRows,
  providerAccountDetail,
  providerAccountRow,
} from "~/tui/state/provider-usage";

function ProviderUsageBody({
  width,
  active,
  detail,
  onSelect,
  prices,
  rows,
  selectedId,
  status,
  subTab,
  wide,
}: {
  readonly active: boolean;
  readonly detail?: ProviderAccountDetailView;
  readonly onSelect: (name: string) => void;
  readonly prices: readonly ModelPriceRowView[];
  readonly rows: readonly ProviderAccountRowView[];
  readonly selectedId?: string;
  readonly status: ProviderUsageStatus;
  readonly subTab: ProviderUsageState["subTab"];
  readonly wide: boolean;
  readonly width: number;
}) {
  if (subTab === "prices") {
    return (
      <ModelPricesPanel
        active={active}
        compact={width < 52}
        rows={prices}
        status={status}
        wide={wide}
      />
    );
  }
  if (wide) {
    return (
      <box flexDirection="row" flexGrow={1} gap={1} minHeight={0}>
        <box flexBasis={0} flexDirection="column" flexGrow={3} minWidth={0}>
          <ProviderAccountsPanel
            active={active}
            compact={width < 104}
            onSelect={onSelect}
            rows={rows}
            selectedId={selectedId}
            status={status}
            wide={width >= 146}
          />
        </box>
        <box
          border={["left"]}
          borderColor={theme.border.color}
          flexBasis={0}
          flexDirection="column"
          flexGrow={2}
          minWidth={0}
        >
          <ProviderAccountDetail detail={detail} />
        </box>
      </box>
    );
  }
  return (
    <box flexDirection="column" flexGrow={1} gap={1} minHeight={0}>
      <box flexDirection="column" flexGrow={1} minHeight={5}>
        <ProviderAccountsPanel
          active={active}
          compact={width < 68}
          onSelect={onSelect}
          rows={rows}
          selectedId={selectedId}
          status={status}
          wide={wide}
        />
      </box>
      <box flexDirection="column" flexGrow={1} minHeight={5}>
        <ProviderAccountDetail detail={detail} />
      </box>
    </box>
  );
}

export function DashboardProviderUsage({
  width,
  active,
  usage,
  wide,
}: {
  readonly active: boolean;
  readonly usage: ProviderUsageState;
  readonly wide: boolean;
  readonly width: number;
}) {
  const {
    available,
    error,
    loading,
    refresh,
    report,
    selectedAccount,
    subTab,
  } = usage;
  const handleRefresh = useCallback(() => {
    refresh(true);
  }, [refresh]);
  const accounts = report?.accounts ?? [];
  const rows = accounts.map((account) => providerAccountRow(account));
  const chosen =
    accounts.find((account) => account.name === selectedAccount) ?? accounts[0];
  const detail = chosen ? providerAccountDetail(chosen) : undefined;
  const prices = modelPriceRows(report?.prices ?? []);
  const age = report ? formatAge(report.fetchedAt) : undefined;
  let status: ProviderUsageStatus;
  if (!available) {
    status = "disconnected";
  } else if (report !== undefined) {
    status = "ready";
  } else if (error === undefined) {
    status = "loading";
  } else {
    status = "error";
  }

  return (
    <box flexDirection="column" flexGrow={1} gap={1} minHeight={0}>
      <ProviderUsageToolbar
        age={age}
        loading={loading}
        onRefresh={handleRefresh}
        onSubTab={usage.setSubTab}
        status={status}
        subTab={subTab}
      />
      {error && (
        <box flexShrink={0} paddingLeft={1}>
          <text fg={theme.colors.error}>
            Provider usage query failed: {error}
          </text>
        </box>
      )}
      <ProviderUsageBody
        active={active}
        detail={detail}
        onSelect={usage.selectAccount}
        prices={prices}
        rows={rows}
        selectedId={chosen?.name}
        status={status}
        subTab={subTab}
        wide={wide}
        width={width}
      />
    </box>
  );
}
