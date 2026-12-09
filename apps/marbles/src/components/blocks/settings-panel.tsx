import { Action } from "~/components/ui/action";
import { Panel } from "~/components/ui/panel";
import { SelectableRow } from "~/components/ui/selectable-row";
import { Text } from "~/components/ui/text";
import { theme } from "~/components/ui/theme";
import type {
  ProviderSettingAction,
  ProviderSettingSnapshot,
  SettingsScope,
  SettingsSnapshot,
  ThemeName,
  WorkspaceConfigSnapshot,
} from "~/model/settings";

export interface ThemeChoice {
  readonly label: string;
  readonly name: ThemeName;
  readonly swatches: {
    readonly accent: string;
    readonly background: string;
    readonly primary: string;
  };
}

export interface SettingsView extends SettingsSnapshot {
  readonly label: string;
  readonly themes: readonly ThemeChoice[];
}

const SETUP_DETECTED_ACTION: ProviderSettingAction = {
  kind: "setup-detected",
};

function normalizedIndex(
  index: number | undefined,
  length: number
): number | undefined {
  if (length <= 0) {
    return undefined;
  }
  const value = Math.trunc(index ?? 0);
  return ((value % length) + length) % length;
}

function ThemeChoices({
  current,
  themes,
  onTheme,
}: {
  readonly current: ThemeName;
  readonly themes: readonly ThemeChoice[];
  readonly onTheme: (name: ThemeName) => void;
}) {
  return themes.map(({ label, name, swatches }) => (
    <SelectableRow
      id={`theme:${name}`}
      key={name}
      onSelect={onTheme}
      selected={current === name}
      value={name}
    >
      <Text flexGrow={1} minWidth={0} truncate wrapMode="none">
        {label}
      </Text>
      <text flexShrink={0} wrapMode="none">
        <span bg={swatches.background}>{"  "}</span>
        <span bg={swatches.primary}>{"  "}</span>
        <span bg={swatches.accent}>{"  "}</span>
      </text>
    </SelectableRow>
  ));
}

function ScopeTabs({
  activeScope,
  onScope,
  workspaceName,
}: {
  readonly activeScope: SettingsScope;
  readonly onScope?: (scope: SettingsScope) => void;
  readonly workspaceName: string;
}) {
  const workspaceLabel = `Workspace (${workspaceName})`;
  if (!onScope) {
    return (
      <box columnGap={2} flexDirection="row" flexWrap="wrap">
        <Text>
          {activeScope === "global" ? <strong>Global</strong> : "Global"}
        </Text>
        <Text>
          {activeScope === "workspace" ? (
            <strong>{workspaceLabel}</strong>
          ) : (
            workspaceLabel
          )}
        </Text>
      </box>
    );
  }
  return (
    <box columnGap={2} flexDirection="row" flexWrap="wrap">
      <Action
        active={activeScope === "global"}
        id="settings:scope:global"
        label="Global"
        onAction={onScope}
        value="global"
      />
      <Action
        active={activeScope === "workspace"}
        id="settings:scope:workspace"
        label={workspaceLabel}
        onAction={onScope}
        value="workspace"
      />
    </box>
  );
}

function ConfiguredProviderRow({
  entry,
  onProviderAction,
  selected,
}: {
  readonly entry: ProviderSettingSnapshot;
  readonly onProviderAction?: (action: ProviderSettingAction) => void;
  readonly selected: boolean;
}) {
  const displayName =
    entry.label === entry.id ? entry.label : `${entry.label} (${entry.id})`;
  const toggleAction: ProviderSettingAction = {
    id: entry.id,
    kind: entry.enabled ? "disable" : "enable",
  };
  return (
    <box columnGap={2} flexDirection="row" flexWrap="wrap">
      <Text>
        <span
          fg={selected ? theme.colors.primary : theme.colors.mutedForeground}
        >
          {selected ? "› " : "  "}
        </span>
        {selected ? <strong>{displayName}</strong> : displayName}
      </Text>
      {onProviderAction ? (
        <Action
          active={entry.enabled}
          id={`provider:toggle:${entry.id}`}
          label={entry.enabled ? "Enabled" : "Disabled"}
          onAction={onProviderAction}
          value={toggleAction}
        />
      ) : (
        <Text>
          <span fg={theme.colors.mutedForeground}>
            {entry.enabled ? "Enabled" : "Disabled"}
          </span>
        </Text>
      )}
    </box>
  );
}

function ProvidersSection({
  onProviderAction,
  providers,
  selectedProvider,
}: {
  readonly onProviderAction?: (action: ProviderSettingAction) => void;
  readonly providers: readonly ProviderSettingSnapshot[];
  readonly selectedProvider?: number;
}) {
  const activeIndex = normalizedIndex(selectedProvider, providers.length);
  const indexed = providers.map((entry, index) => ({ entry, index }));
  const configured = indexed.filter(
    ({ entry }) => entry.status === "configured"
  );
  const detected = indexed.filter(({ entry }) => entry.status === "detected");
  const detectedSelected = detected.some(({ index }) => index === activeIndex);

  return (
    <box flexDirection="column">
      <Text>
        <strong>Providers</strong>
      </Text>
      {configured.map(({ entry, index }) => (
        <ConfiguredProviderRow
          entry={entry}
          key={entry.id}
          onProviderAction={onProviderAction}
          selected={index === activeIndex}
        />
      ))}
      {detected.length > 0 && (
        <box flexDirection="column">
          <Text>
            <span
              fg={
                detectedSelected
                  ? theme.colors.primary
                  : theme.colors.mutedForeground
              }
            >
              {detectedSelected ? "› " : "  "}
            </span>
            <span fg={theme.colors.mutedForeground}>
              Detected: {detected.map(({ entry }) => entry.label).join(", ")}
            </span>
          </Text>
          {onProviderAction && (
            <Action
              id="provider:setup-detected"
              label="Use detected providers"
              onAction={onProviderAction}
              value={SETUP_DETECTED_ACTION}
            />
          )}
        </box>
      )}
      {providers.length === 0 ? (
        <Text>
          <span fg={theme.colors.mutedForeground}>
            No providers configured or detected.
          </span>
        </Text>
      ) : (
        onProviderAction && (
          <Text>
            <span fg={theme.colors.mutedForeground}>
              {providers.length > 1
                ? "[ ] select provider · p toggle provider"
                : "p toggle provider"}
            </span>
          </Text>
        )
      )}
    </box>
  );
}

function WorkspaceConfigSection({
  config,
}: {
  readonly config: WorkspaceConfigSnapshot;
}) {
  const poolsLabel =
    config.pools.length > 0 ? config.pools.join(", ") : "default";
  return (
    <box flexDirection="column" gap={1}>
      <box flexDirection="column">
        <Text>
          <strong>Workspace config</strong> · {config.workspaceName}
        </Text>
        <text fg={theme.colors.mutedForeground} wrapMode="word">
          {config.indexPath ?? config.configPath}
        </text>
        {config.indexPath === null && (
          <text fg={theme.colors.mutedForeground} wrapMode="word">
            index.ts is not created yet (using default workspace config).
          </text>
        )}
      </box>
      <box flexDirection="column">
        <Text>
          Sandbox: <strong>{config.sandbox}</strong>
        </Text>
        <Text>
          Worktree: <strong>{config.worktree}</strong>
        </Text>
        <Text>
          Profile: <strong>{config.profile}</strong>
        </Text>
        <Text>
          Pools: <strong>{poolsLabel}</strong>
        </Text>
      </box>
      <text fg={theme.colors.mutedForeground} wrapMode="word">
        Edit index.ts to change workspace config. Press Tab for Global settings
        (Theme &amp; Providers).
      </text>
    </box>
  );
}

function SettingsProblemBanner({
  path,
  problem,
}: {
  readonly path: string;
  readonly problem: string;
}) {
  return (
    <box flexDirection="column">
      <text fg={theme.colors.warning} wrapMode="word">
        {problem}
      </text>
      <text fg={theme.colors.mutedForeground} wrapMode="word">
        {path}
      </text>
    </box>
  );
}

function WorkspaceSettingsPanel({
  onScope,
  settings,
  workspaceConfig,
}: {
  readonly onScope?: (scope: SettingsScope) => void;
  readonly settings?: SettingsView;
  readonly workspaceConfig: WorkspaceConfigSnapshot;
}) {
  const header = (
    <box flexDirection="column" gap={1} paddingBottom={1}>
      <ScopeTabs
        activeScope="workspace"
        onScope={onScope}
        workspaceName={workspaceConfig.workspaceName}
      />
      {settings?.problem && (
        <SettingsProblemBanner
          path={settings.path}
          problem={settings.problem}
        />
      )}
    </box>
  );
  return (
    <Panel active header={header} id="panel:settings" title="Settings">
      <WorkspaceConfigSection config={workspaceConfig} />
    </Panel>
  );
}

function GlobalSettingsHeader({
  onProviderAction,
  onRail,
  onScope,
  onTheme,
  rail,
  selectedProvider,
  settings,
}: {
  readonly onProviderAction?: (action: ProviderSettingAction) => void;
  readonly onRail?: (show: boolean) => void;
  readonly onScope?: (scope: SettingsScope) => void;
  readonly onTheme?: (name: ThemeName) => void;
  readonly rail?: boolean;
  readonly selectedProvider?: number;
  readonly settings?: SettingsView;
}) {
  const workspaceConfig = settings?.workspaceConfig;
  return (
    <box flexDirection="column" gap={1} paddingBottom={1}>
      {workspaceConfig !== undefined && (
        <ScopeTabs
          activeScope="global"
          onScope={onScope}
          workspaceName={workspaceConfig.workspaceName}
        />
      )}
      {settings ? (
        <>
          {settings.providers !== undefined && (
            <ProvidersSection
              onProviderAction={onProviderAction}
              providers={settings.providers}
              selectedProvider={selectedProvider}
            />
          )}
          <Text>
            Theme: <strong>{settings.label}</strong>
            {!onTheme && (
              <span fg={theme.colors.mutedForeground}> read-only here</span>
            )}
          </Text>
          {settings.problem && (
            <SettingsProblemBanner
              path={settings.path}
              problem={settings.problem}
            />
          )}
          <Text>Applies to all workspaces</Text>
          <Text>
            Preview <span fg={theme.colors.primary}>dreaming</span>{" "}
            <span fg={theme.colors.success}>complete</span>
          </Text>
        </>
      ) : (
        <Text>This host has no settings to change.</Text>
      )}
      {onRail && (
        <box flexDirection="column">
          <Text>Workspace navigation · this terminal</Text>
          <box columnGap={2} flexDirection="row" flexWrap="wrap">
            <Action
              active={!rail}
              label="Picker"
              onAction={onRail}
              value={false}
            />
            <Action
              active={rail}
              label="Rail (wide terminals)"
              onAction={onRail}
              value={true}
            />
          </box>
        </box>
      )}
    </box>
  );
}

export function SettingsBlock({
  settings,
  onTheme,
  onProviderAction,
  onRail,
  rail,
  scope,
  onScope,
  selectedProvider,
}: {
  readonly settings?: SettingsView;
  readonly onTheme?: (name: ThemeName) => void;
  readonly onProviderAction?: (action: ProviderSettingAction) => void;
  readonly onRail?: (show: boolean) => void;
  readonly rail?: boolean;
  readonly scope?: SettingsScope;
  readonly onScope?: (scope: SettingsScope) => void;
  readonly selectedProvider?: number;
}) {
  const workspaceConfig = settings?.workspaceConfig;
  const activeScope: SettingsScope =
    scope === "workspace" && workspaceConfig !== undefined
      ? "workspace"
      : "global";

  if (activeScope === "workspace" && workspaceConfig !== undefined) {
    return (
      <WorkspaceSettingsPanel
        onScope={onScope}
        settings={settings}
        workspaceConfig={workspaceConfig}
      />
    );
  }

  return (
    <Panel
      active
      header={
        <GlobalSettingsHeader
          onProviderAction={onProviderAction}
          onRail={onRail}
          onScope={onScope}
          onTheme={onTheme}
          rail={rail}
          selectedProvider={selectedProvider}
          settings={settings}
        />
      }
      id="panel:settings"
      selectedId={settings && onTheme ? `theme:${settings.theme}` : undefined}
      title="Settings"
    >
      {settings && onTheme && (
        <ThemeChoices
          current={settings.theme}
          onTheme={onTheme}
          themes={settings.themes}
        />
      )}
    </Panel>
  );
}
