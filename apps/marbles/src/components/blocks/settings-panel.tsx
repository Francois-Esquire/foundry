import { useCallback, useState } from "react";
import { Action } from "~/components/ui/action";
import { Panel } from "~/components/ui/panel";
import { SelectableRow } from "~/components/ui/selectable-row";
import { Text } from "~/components/ui/text";
import { theme } from "~/components/ui/theme";
import type {
  ConfigProvenance,
  GlobalDefaults,
  ProviderSettingSnapshot,
  ResolvedBooleanSetting,
  SettingsChange,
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

type DefaultKey = "sandbox" | "worktree";

const PROVENANCE_LABEL: Readonly<Record<ConfigProvenance, string>> = {
  default: "default",
  global: "inherited from Global",
  workspace: "override in index.ts",
};

const SETUP_DETECTED_CHANGE: SettingsChange = {
  providerAction: { kind: "setup-detected" },
};

function formatDefaultValue(value: boolean | undefined): string {
  if (value === undefined) {
    return "Default (off)";
  }
  return value ? "On" : "Off";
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
  onSelect,
  workspaceName,
}: {
  readonly activeScope: SettingsScope;
  readonly onSelect: (scope: SettingsScope) => void;
  readonly workspaceName?: string;
}) {
  return (
    <box columnGap={2} flexDirection="row" flexWrap="wrap">
      <Action
        active={activeScope === "global"}
        id="settings:scope:global"
        label="Global"
        onAction={onSelect}
        value="global"
      />
      {workspaceName !== undefined && (
        <Action
          active={activeScope === "workspace"}
          id="settings:scope:workspace"
          label={`Workspace (${workspaceName})`}
          onAction={onSelect}
          value="workspace"
        />
      )}
    </box>
  );
}

function ProvidersSection({
  onSettingsChange,
  providers,
}: {
  readonly onSettingsChange?: (changes: SettingsChange) => void;
  readonly providers: readonly ProviderSettingSnapshot[];
}) {
  const configured = providers.filter((entry) => entry.status === "configured");
  const detected = providers.filter((entry) => entry.status === "detected");

  return (
    <box flexDirection="column">
      <Text>
        <strong>Providers</strong>
      </Text>
      {configured.map((entry) => {
        const displayName =
          entry.label === entry.id
            ? entry.label
            : `${entry.label} (${entry.id})`;
        const toggleChange: SettingsChange = {
          providerAction: {
            id: entry.id,
            kind: entry.enabled ? "disable" : "enable",
          },
        };
        return (
          <box columnGap={2} flexDirection="row" flexWrap="wrap" key={entry.id}>
            <Text>{displayName}</Text>
            {onSettingsChange ? (
              <Action
                active={entry.enabled}
                id={`provider:toggle:${entry.id}`}
                label={entry.enabled ? "Enabled" : "Disabled"}
                onAction={onSettingsChange}
                value={toggleChange}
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
      })}
      {detected.length > 0 && (
        <box flexDirection="column">
          <Text>
            <span fg={theme.colors.mutedForeground}>
              Detected: {detected.map((entry) => entry.label).join(", ")}
            </span>
          </Text>
          {onSettingsChange && (
            <Action
              id="provider:setup-detected"
              label="Use detected providers"
              onAction={onSettingsChange}
              value={SETUP_DETECTED_CHANGE}
            />
          )}
        </box>
      )}
      {configured.length === 0 && detected.length === 0 && (
        <Text>
          <span fg={theme.colors.mutedForeground}>
            No providers configured or detected.
          </span>
        </Text>
      )}
    </box>
  );
}

function GlobalDefaultRow({
  label,
  onSettingsChange,
  settingKey,
  value,
}: {
  readonly label: string;
  readonly onSettingsChange?: (changes: SettingsChange) => void;
  readonly settingKey: DefaultKey;
  readonly value: boolean | undefined;
}) {
  const defaultChange: SettingsChange = { defaults: { [settingKey]: null } };
  const onChange: SettingsChange = { defaults: { [settingKey]: true } };
  const offChange: SettingsChange = { defaults: { [settingKey]: false } };
  return (
    <box columnGap={2} flexDirection="row" flexWrap="wrap">
      <Text>{label}:</Text>
      {onSettingsChange ? (
        <>
          <Action
            active={value === undefined}
            id={`global-default:${settingKey}:default`}
            label="Default (off)"
            onAction={onSettingsChange}
            value={defaultChange}
          />
          <Action
            active={value === true}
            id={`global-default:${settingKey}:on`}
            label="On"
            onAction={onSettingsChange}
            value={onChange}
          />
          <Action
            active={value === false}
            id={`global-default:${settingKey}:off`}
            label="Off"
            onAction={onSettingsChange}
            value={offChange}
          />
        </>
      ) : (
        <Text>{formatDefaultValue(value)}</Text>
      )}
    </box>
  );
}

function GlobalDefaultsSection({
  defaults,
  onSettingsChange,
}: {
  readonly defaults?: GlobalDefaults;
  readonly onSettingsChange?: (changes: SettingsChange) => void;
}) {
  return (
    <box flexDirection="column">
      <Text>
        <strong>Inherited workspace defaults</strong>
      </Text>
      <GlobalDefaultRow
        label="Sandbox"
        onSettingsChange={onSettingsChange}
        settingKey="sandbox"
        value={defaults?.sandbox}
      />
      <GlobalDefaultRow
        label="Worktree"
        onSettingsChange={onSettingsChange}
        settingKey="worktree"
        value={defaults?.worktree}
      />
    </box>
  );
}

function WorkspaceDefaultRow({
  editable,
  label,
  onSettingsChange,
  resolved,
  settingKey,
}: {
  readonly editable: boolean;
  readonly label: string;
  readonly onSettingsChange?: (changes: SettingsChange) => void;
  readonly resolved: ResolvedBooleanSetting;
  readonly settingKey: DefaultKey;
}) {
  const inheritChange: SettingsChange = {
    workspaceConfig: { [settingKey]: "inherit" },
  };
  const onChange: SettingsChange = { workspaceConfig: { [settingKey]: true } };
  const offChange: SettingsChange = {
    workspaceConfig: { [settingKey]: false },
  };
  return (
    <box flexDirection="column">
      <Text>
        {label}: <strong>{resolved.value ? "On" : "Off"}</strong>{" "}
        <span fg={theme.colors.mutedForeground}>
          ({PROVENANCE_LABEL[resolved.source]})
        </span>
      </Text>
      {editable && onSettingsChange && (
        <box columnGap={2} flexDirection="row" flexWrap="wrap">
          <Action
            active={resolved.source !== "workspace"}
            id={`workspace-config:${settingKey}:inherit`}
            label="Inherit (Global)"
            onAction={onSettingsChange}
            value={inheritChange}
          />
          <Action
            active={resolved.source === "workspace" && resolved.value}
            id={`workspace-config:${settingKey}:on`}
            label="On"
            onAction={onSettingsChange}
            value={onChange}
          />
          <Action
            active={resolved.source === "workspace" && !resolved.value}
            id={`workspace-config:${settingKey}:off`}
            label="Off"
            onAction={onSettingsChange}
            value={offChange}
          />
        </box>
      )}
    </box>
  );
}

function WorkspaceConfigSection({
  config,
  onSettingsChange,
}: {
  readonly config: WorkspaceConfigSnapshot;
  readonly onSettingsChange?: (changes: SettingsChange) => void;
}) {
  return (
    <box flexDirection="column" gap={1}>
      <box flexDirection="column">
        <Text>
          <strong>Workspace config</strong> · {config.workspaceName}
        </Text>
        {config.indexPath !== null && (
          <text fg={theme.colors.mutedForeground} wrapMode="word">
            {config.indexPath}
          </text>
        )}
        {config.editable ? (
          <text fg={theme.colors.mutedForeground} wrapMode="word">
            {config.exists
              ? "Overrides are saved to index.ts."
              : "index.ts does not exist yet; it will be created on edit."}
          </text>
        ) : (
          <text fg={theme.colors.warning} wrapMode="word">
            {config.editableReason ??
              "This workspace config cannot be edited here."}
          </text>
        )}
      </box>
      <WorkspaceDefaultRow
        editable={config.editable}
        label="Sandbox"
        onSettingsChange={onSettingsChange}
        resolved={config.sandbox}
        settingKey="sandbox"
      />
      <WorkspaceDefaultRow
        editable={config.editable}
        label="Worktree"
        onSettingsChange={onSettingsChange}
        resolved={config.worktree}
        settingKey="worktree"
      />
      <text fg={theme.colors.mutedForeground} wrapMode="word">
        Providers and theme live in Global settings.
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
  onSettingsChange,
  settings,
  workspaceConfig,
}: {
  readonly onScope: (scope: SettingsScope) => void;
  readonly onSettingsChange?: (changes: SettingsChange) => void;
  readonly settings?: SettingsView;
  readonly workspaceConfig: WorkspaceConfigSnapshot;
}) {
  const header = (
    <box flexDirection="column" gap={1} paddingBottom={1}>
      <ScopeTabs
        activeScope="workspace"
        onSelect={onScope}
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
      <WorkspaceConfigSection
        config={workspaceConfig}
        onSettingsChange={onSettingsChange}
      />
    </Panel>
  );
}

export function SettingsBlock({
  settings,
  onTheme,
  onSettingsChange,
  onRail,
  rail,
  scope,
  onScope,
}: {
  readonly settings?: SettingsView;
  readonly onTheme?: (name: ThemeName) => void;
  readonly onSettingsChange?: (changes: SettingsChange) => void;
  readonly onRail?: (show: boolean) => void;
  readonly rail?: boolean;
  readonly scope?: SettingsScope;
  readonly onScope?: (scope: SettingsScope) => void;
}) {
  const workspaceConfig = settings?.workspaceConfig;
  const hasWorkspace = workspaceConfig !== undefined;
  const [localScope, setLocalScope] = useState<SettingsScope>(
    hasWorkspace ? "workspace" : "global"
  );
  const requestedScope = scope ?? localScope;
  const activeScope: SettingsScope =
    requestedScope === "workspace" && !hasWorkspace ? "global" : requestedScope;
  const selectScope = useCallback(
    (next: SettingsScope) => {
      if (onScope) {
        onScope(next);
      } else {
        setLocalScope(next);
      }
    },
    [onScope]
  );
  const changeThemeViaSettings = useCallback(
    (name: ThemeName) => {
      onSettingsChange?.({ theme: name });
    },
    [onSettingsChange]
  );

  const hasGlobalControls =
    onSettingsChange !== undefined ||
    settings?.providers !== undefined ||
    settings?.defaults !== undefined;
  const showScopeTabs =
    hasWorkspace ||
    hasGlobalControls ||
    scope !== undefined ||
    onScope !== undefined;
  const handleTheme =
    onTheme ?? (onSettingsChange ? changeThemeViaSettings : undefined);

  if (activeScope === "workspace" && workspaceConfig !== undefined) {
    return (
      <WorkspaceSettingsPanel
        onScope={selectScope}
        onSettingsChange={onSettingsChange}
        settings={settings}
        workspaceConfig={workspaceConfig}
      />
    );
  }

  const header = (
    <box flexDirection="column" gap={1} paddingBottom={1}>
      {showScopeTabs && (
        <ScopeTabs
          activeScope={activeScope}
          onSelect={selectScope}
          workspaceName={workspaceConfig?.workspaceName}
        />
      )}
      {settings ? (
        <>
          {hasGlobalControls && (
            <>
              <ProvidersSection
                onSettingsChange={onSettingsChange}
                providers={settings.providers ?? []}
              />
              <GlobalDefaultsSection
                defaults={settings.defaults}
                onSettingsChange={onSettingsChange}
              />
            </>
          )}
          <Text>
            Theme: <strong>{settings.label}</strong>
            {!handleTheme && (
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

  return (
    <Panel
      active
      header={header}
      id="panel:settings"
      selectedId={
        settings && handleTheme ? `theme:${settings.theme}` : undefined
      }
      title="Settings"
    >
      {settings && handleTheme && (
        <ThemeChoices
          current={settings.theme}
          onTheme={handleTheme}
          themes={settings.themes}
        />
      )}
    </Panel>
  );
}
