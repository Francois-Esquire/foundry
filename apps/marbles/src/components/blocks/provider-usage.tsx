import { Action } from "~/components/ui/action";
import { KeyValue } from "~/components/ui/key-value";
import { Panel } from "~/components/ui/panel";
import { SelectableRow } from "~/components/ui/selectable-row";
import { Text } from "~/components/ui/text";
import { theme } from "~/components/ui/theme";
import { Words } from "~/components/ui/words";

export type UsageTone = "ok" | "warn" | "danger" | "muted";
export type ProviderUsageSubTab = "accounts" | "prices";
export type ProviderUsageStatus =
  | "disconnected"
  | "loading"
  | "ready"
  | "error";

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

export interface DetailField {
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

function toneColor(tone: UsageTone | undefined): string {
  switch (tone) {
    case "danger":
      return theme.colors.error;
    case "warn":
      return theme.colors.warning;
    case "ok":
      return theme.colors.success;
    case "muted":
      return theme.colors.mutedForeground;
    default:
      return theme.colors.foreground;
  }
}

function WindowCell({
  cell,
  showReset = false,
  width,
}: {
  readonly cell?: WindowCellView;
  readonly showReset?: boolean;
  readonly width: number;
}) {
  if (!cell) {
    return (
      <text fg={theme.colors.mutedForeground} flexShrink={0} width={width}>
        —
      </text>
    );
  }
  const suffix = showReset && cell.reset ? ` (${cell.reset})` : "";
  return (
    <text
      fg={toneColor(cell.tone)}
      flexShrink={0}
      truncate
      width={width}
      wrapMode="none"
    >
      {cell.bar} {cell.label}
      <span fg={theme.colors.mutedForeground}>{suffix}</span>
    </text>
  );
}

function accountsEmptyMessage(status: ProviderUsageStatus): string {
  switch (status) {
    case "disconnected":
      return "Daemon not running. Start Marbles to inspect live provider accounts and limits.";
    case "loading":
      return "Loading provider accounts…";
    case "error":
      return "Could not load provider accounts.";
    case "ready":
      return "No provider accounts configured.";
    default:
      return status satisfies never;
  }
}

function pricesEmptyMessage(status: ProviderUsageStatus): string {
  switch (status) {
    case "disconnected":
      return "Daemon not running. Start Marbles to load model list prices.";
    case "loading":
      return "Loading model list prices…";
    case "error":
      return "Could not load model list prices.";
    case "ready":
      return "No models available from configured providers.";
    default:
      return status satisfies never;
  }
}

export function ProviderUsageToolbar({
  age,
  loading,
  onRefresh,
  onSubTab,
  status = "ready",
  subTab,
}: {
  readonly age?: string;
  readonly loading: boolean;
  readonly onRefresh: () => void;
  readonly onSubTab: (tab: ProviderUsageSubTab) => void;
  readonly status?: ProviderUsageStatus;
  readonly subTab: ProviderUsageSubTab;
}) {
  let statusText = "";
  if (status === "disconnected") {
    statusText = "Daemon not running";
  } else if (loading || status === "loading") {
    statusText = "Loading provider accounts…";
  } else if (age) {
    statusText = `Updated ${age}`;
  }
  return (
    <box
      columnGap={2}
      flexDirection="row"
      flexShrink={0}
      flexWrap="wrap"
      justifyContent="space-between"
      paddingLeft={1}
      paddingRight={1}
    >
      <box flexDirection="row" gap={2}>
        <Action
          active={subTab === "accounts"}
          id="usage-tab:accounts"
          label="Accounts & Limits"
          onAction={onSubTab}
          value="accounts"
        />
        <Action
          active={subTab === "prices"}
          id="usage-tab:prices"
          label="Model Prices"
          onAction={onSubTab}
          value="prices"
        />
      </box>
      <box flexDirection="row" gap={2}>
        <text fg={theme.colors.mutedForeground} wrapMode="none">
          {statusText}
        </text>
        <Action
          id="usage:refresh"
          label="r refresh"
          onAction={onRefresh}
          value="refresh"
        />
      </box>
    </box>
  );
}

export function ProviderAccountsPanel({
  active,
  onSelect,
  rows,
  selectedId,
  status = "ready",
  wide,
  compact,
}: {
  readonly compact?: boolean;
  readonly active: boolean;
  readonly onSelect: (id: string) => void;
  readonly rows: readonly ProviderAccountRowView[];
  readonly selectedId?: string;
  readonly status?: ProviderUsageStatus;
  readonly wide: boolean;
}) {
  const windowCol = 11;
  const nameCol = 11;
  const statusCol = 9;
  return (
    <Panel
      active={active}
      id="panel:provider-accounts"
      scrollable={active}
      selectedId={selectedId ? `provider-account:${selectedId}` : undefined}
      title="Provider Accounts & Limits · live"
    >
      {rows.length === 0 && <Text>{accountsEmptyMessage(status)}</Text>}
      {compact &&
        rows.map((row) => (
          <SelectableRow
            id={`provider-account:${row.id}`}
            key={row.id}
            onSelect={onSelect}
            selected={row.id === selectedId}
            value={row.id}
          >
            <box flexGrow={1} flexShrink={1} minWidth={0}>
              <Text truncate wrapMode="none">
                <strong>{row.name}</strong>{" "}
                <span fg={toneColor(row.statusTone)}>{row.status}</span>{" "}
                {row.spend}
              </Text>
              <Text fg={theme.colors.mutedForeground} wrapMode="word">
                Hourly {row.hourly?.label ?? "—"} Weekly{" "}
                {row.weekly?.label ?? "—"} {row.plan ?? row.billing}
              </Text>
            </box>
          </SelectableRow>
        ))}
      {!compact && rows.length > 0 && (
        <box flexDirection="column" gap={0}>
          <box flexDirection="row" flexShrink={0} gap={1} paddingLeft={2}>
            <text
              fg={theme.colors.mutedForeground}
              flexShrink={0}
              width={nameCol}
            >
              Account
            </text>
            <text fg={theme.colors.mutedForeground} flexShrink={0} width={7}>
              Plan
            </text>
            <text
              fg={theme.colors.mutedForeground}
              flexShrink={0}
              width={windowCol}
            >
              Hourly
            </text>
            <text
              fg={theme.colors.mutedForeground}
              flexShrink={0}
              width={windowCol}
            >
              Weekly
            </text>
            <text
              fg={theme.colors.mutedForeground}
              flexShrink={0}
              width={statusCol}
            >
              Status
            </text>
            {wide && (
              <text
                fg={theme.colors.mutedForeground}
                flexGrow={1}
                minWidth={0}
                truncate
                wrapMode="none"
              >
                Spend
              </text>
            )}
          </box>
          {rows.map((row) => (
            <SelectableRow
              id={`provider-account:${row.id}`}
              key={row.id}
              onSelect={onSelect}
              selected={row.id === selectedId}
              value={row.id}
            >
              <box flexGrow={1} minWidth={0}>
                <box flexDirection="row" gap={1} height={1}>
                  <Text flexShrink={0} truncate width={nameCol} wrapMode="none">
                    {row.name}
                  </Text>
                  <text
                    fg={theme.colors.mutedForeground}
                    flexShrink={0}
                    truncate
                    width={7}
                    wrapMode="none"
                  >
                    {row.plan ?? row.billing ?? "—"}
                  </text>
                  <WindowCell cell={row.hourly} width={windowCol} />
                  <WindowCell cell={row.weekly} width={windowCol} />
                  <text
                    fg={toneColor(row.statusTone)}
                    flexShrink={0}
                    truncate
                    width={statusCol}
                    wrapMode="none"
                  >
                    {row.status}
                  </text>
                  {wide && (
                    <Text flexGrow={1} minWidth={0} truncate wrapMode="none">
                      {row.spend}
                    </Text>
                  )}
                </box>
                {!wide && row.spend && row.spend !== "—" && (
                  <Text fg={theme.colors.mutedForeground} wrapMode="word">
                    Spend {row.spend}
                  </Text>
                )}
              </box>
            </SelectableRow>
          ))}
        </box>
      )}
    </Panel>
  );
}

export function ProviderAccountDetail({
  detail,
}: {
  readonly detail?: ProviderAccountDetailView;
}) {
  return (
    <Panel
      id="panel:provider-account-detail"
      scrollable
      title={detail ? `Account · ${detail.name}` : "Account Details"}
    >
      {detail ? (
        <box flexDirection="column" gap={1}>
          {detail.identity.length > 0 && (
            <KeyValue
              items={detail.identity.map((item) => ({
                ...(item.tone ? { color: toneColor(item.tone) } : {}),
                key: item.key,
                value: item.value,
              }))}
            />
          )}
          {detail.limits.length > 0 && (
            <box flexDirection="column" flexShrink={0}>
              <Text>
                <strong>Limits</strong>
              </Text>
              <KeyValue
                items={detail.limits.map((item) => ({
                  ...(item.tone ? { color: toneColor(item.tone) } : {}),
                  key: item.key,
                  value: item.value,
                }))}
              />
            </box>
          )}
          {detail.modelWindows.length > 0 && (
            <box flexDirection="column" flexShrink={0}>
              <Text>
                <strong>Per-model windows</strong>
              </Text>
              {detail.modelWindows.map((entry) => (
                <box flexDirection="row" gap={2} key={entry.label}>
                  <Text flexShrink={0} width={16} wrapMode="none">
                    {entry.label}
                  </Text>
                  <WindowCell cell={entry.window} showReset width={24} />
                </box>
              ))}
            </box>
          )}
          {detail.consumption.length > 0 && (
            <box flexDirection="column" flexShrink={0}>
              <Text>
                <strong>Consumption</strong>
              </Text>
              <KeyValue
                items={detail.consumption.map((item) => ({
                  key: item.key,
                  value: item.value,
                }))}
              />
            </box>
          )}
          {detail.notes.map((note) => (
            <Words fg={toneColor(note.tone)} key={note.text}>
              {note.text}
            </Words>
          ))}
        </box>
      ) : (
        <Text>Select a provider account to inspect its limits.</Text>
      )}
    </Panel>
  );
}

export function ModelPricesPanel({
  active,
  rows,
  status = "ready",
  wide,
  compact,
}: {
  readonly compact?: boolean;
  readonly active: boolean;
  readonly rows: readonly ModelPriceRowView[];
  readonly status?: ProviderUsageStatus;
  readonly wide: boolean;
}) {
  const gap = wide ? 2 : 1;
  const providerCol = wide ? 14 : 11;
  const modelMin = wide ? 18 : 10;
  return (
    <Panel
      active={active}
      id="panel:model-prices"
      scrollable={active}
      title="Model List Prices · USD per 1M tokens"
    >
      {rows.length === 0 && <Text>{pricesEmptyMessage(status)}</Text>}
      {compact &&
        rows.map((row) => (
          <box flexShrink={0} key={row.id} marginBottom={1}>
            <Text>
              <span fg={theme.colors.mutedForeground}>{row.provider} / </span>
              <strong>{row.modelId}</strong>
            </Text>
            <Text fg={theme.colors.info}>
              Input {row.input} Output {row.output}
            </Text>
            <Text fg={theme.colors.mutedForeground}>
              Cache {row.cacheRead} / {row.cacheWrite} · {row.context} context
            </Text>
          </box>
        ))}
      {!compact && rows.length > 0 && (
        <box flexDirection="column" gap={0}>
          <box flexDirection="row" flexShrink={0} gap={gap}>
            <text
              fg={theme.colors.mutedForeground}
              flexShrink={0}
              width={providerCol}
            >
              Provider
            </text>
            <text
              fg={theme.colors.mutedForeground}
              flexGrow={1}
              minWidth={modelMin}
            >
              Model
            </text>
            <text fg={theme.colors.mutedForeground} flexShrink={0} width={8}>
              Input
            </text>
            <text fg={theme.colors.mutedForeground} flexShrink={0} width={8}>
              Output
            </text>
            {wide && (
              <>
                <text
                  fg={theme.colors.mutedForeground}
                  flexShrink={0}
                  width={10}
                >
                  Cache In
                </text>
                <text
                  fg={theme.colors.mutedForeground}
                  flexShrink={0}
                  width={11}
                >
                  Cache Out
                </text>
                <text
                  fg={theme.colors.mutedForeground}
                  flexShrink={0}
                  width={8}
                >
                  Context
                </text>
              </>
            )}
          </box>
          {rows.map((row) => (
            <box flexDirection="row" flexShrink={0} gap={gap} key={row.id}>
              <text
                fg={theme.colors.mutedForeground}
                flexShrink={0}
                truncate
                width={providerCol}
                wrapMode="none"
              >
                {row.provider}
              </text>
              <Text flexGrow={1} minWidth={modelMin} truncate wrapMode="none">
                {row.modelId}
              </Text>
              <Text flexShrink={0} width={8} wrapMode="none">
                {row.input}
              </Text>
              <Text flexShrink={0} width={8} wrapMode="none">
                {row.output}
              </Text>
              {wide && (
                <>
                  <text
                    fg={theme.colors.mutedForeground}
                    flexShrink={0}
                    width={10}
                    wrapMode="none"
                  >
                    {row.cacheRead}
                  </text>
                  <text
                    fg={theme.colors.mutedForeground}
                    flexShrink={0}
                    width={11}
                    wrapMode="none"
                  >
                    {row.cacheWrite}
                  </text>
                  <text
                    fg={theme.colors.mutedForeground}
                    flexShrink={0}
                    width={8}
                    wrapMode="none"
                  >
                    {row.context}
                  </text>
                </>
              )}
            </box>
          ))}
        </box>
      )}
    </Panel>
  );
}
