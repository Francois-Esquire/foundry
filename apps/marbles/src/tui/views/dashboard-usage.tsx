import { useCallback } from "react";
import {
  type ModelPriceRowView,
  ModelPricesPanel,
  ProviderAccountDetail,
  type ProviderAccountDetailView,
  type ProviderAccountRowView,
  ProviderAccountsPanel,
  ProviderUsageToolbar,
} from "~/components/blocks/provider-usage";
import { Text } from "~/components/ui/text";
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
  loading,
  onSelect,
  prices,
  ready,
  rows,
  selectedId,
  subTab,
  wide,
}: {
  readonly active: boolean;
  readonly detail?: ProviderAccountDetailView;
  readonly loading: boolean;
  readonly onSelect: (name: string) => void;
  readonly prices: readonly ModelPriceRowView[];
  readonly ready: boolean;
  readonly rows: readonly ProviderAccountRowView[];
  readonly selectedId?: string;
  readonly subTab: ProviderUsageState["subTab"];
  readonly wide: boolean;
  readonly width: number;
}) {
  if (!ready && loading) {
    return (
      <box paddingLeft={1}>
        <Text>Querying provider accounts and list prices…</Text>
      </box>
    );
  }
  if (subTab === "prices") {
    return (
      <ModelPricesPanel
        active={active}
        compact={width < 52}
        rows={prices}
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
  const { error, loading, refresh, report, selectedAccount, subTab } = usage;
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

  return (
    <box flexDirection="column" flexGrow={1} gap={1} minHeight={0}>
      <ProviderUsageToolbar
        age={age}
        loading={loading}
        onRefresh={handleRefresh}
        onSubTab={usage.setSubTab}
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
        loading={loading}
        onSelect={usage.selectAccount}
        prices={prices}
        ready={report !== undefined}
        rows={rows}
        selectedId={chosen?.name}
        subTab={subTab}
        wide={wide}
        width={width}
      />
    </box>
  );
}
