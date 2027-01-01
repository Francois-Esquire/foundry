import { useKeyboard } from "@opentui/react";
import { useCallback, useMemo, useState } from "react";
import { ArgumentForm } from "~/components/blocks/argument-form";
import {
  ClaudeSandboxLoginDialog,
  type StartClaudeLogin,
} from "~/components/blocks/claude-login-dialog";
import { QuitDialog } from "~/components/blocks/quit-dialog";
import { SetupFlow } from "~/components/layouts/setup-flow";
import { Action } from "~/components/ui/action";
import { SelectableRow } from "~/components/ui/selectable-row";
import { Text } from "~/components/ui/text";
import { theme } from "~/components/ui/theme";
import {
  type InputField,
  type InputValues,
  inputProblem,
  parseInputs,
} from "~/lib/definitions/inputs";
import type { StarterKind } from "~/setup/starters";
import type {
  McpTargetState,
  SetupScope,
  SetupSection,
  SetupSnapshot,
} from "~/setup/types";
import { useAsyncAction } from "~/tui/hooks/use-async-action";
import { useQuitGuard } from "~/tui/hooks/use-quit-guard";
import {
  DEFAULT_DRAFT,
  renderModule,
  type SetupDraft,
} from "~/workspace/templates";

export type { SetupSection } from "~/setup/types";

export interface SetupHubActions {
  readonly applyDetectedProviders: (
    scope: SetupScope,
    ids?: readonly string[]
  ) => Promise<string>;
  readonly installMcp: (targetId: string) => Promise<string>;
  readonly installSkill: (scope: SetupScope) => Promise<string>;
  readonly logoutClaudeSandbox?: (providerId?: string) => Promise<string>;
  readonly refresh: () => Promise<SetupSnapshot>;
  readonly removeMcp: (targetId: string) => Promise<string>;
  readonly scaffoldWorkspace: (
    draft: SetupDraft,
    starter?: StarterKind
  ) => Promise<string>;
  readonly startClaudeSandboxLogin?: StartClaudeLogin;
  readonly toggleProvider: (
    id: string,
    enabled: boolean,
    scope: SetupScope
  ) => Promise<string>;
}

interface ProviderRow {
  readonly enabled: boolean;
  readonly id: string;
  readonly kind: "configured" | "detected";
  readonly label: string;
  readonly plugin: string;
  readonly sandboxSignedIn?: boolean;
  readonly scope: SetupScope;
  readonly taken?: string;
}

const WORKSPACE_FIELDS: readonly InputField[] = [
  { label: "Step name", name: "name", required: true, type: "text" },
  { label: "Additional instructions", name: "instructions", type: "multiline" },
];
const WORKSPACE_PROBLEM = inputProblem(WORKSPACE_FIELDS);
const parseWorkspace = (values: InputValues) =>
  parseInputs(WORKSPACE_FIELDS, values);

const SECTION_KEYS: Readonly<Record<string, SetupSection>> = {
  "1": "providers",
  "2": "workspace",
  "3": "mcp",
  "4": "skills",
};

function initialSectionFor(
  snapshot: SetupSnapshot,
  mode: "onboarding" | "standalone"
): SetupSection {
  if (mode === "onboarding") {
    if (
      !(snapshot.providers.hasActiveProvider || snapshot.providers.configured)
    ) {
      return "providers";
    }
    if (!snapshot.workspace.hasSource) {
      return "workspace";
    }
  }
  return "providers";
}

function providerSummaryBadge(snapshot: SetupSnapshot): string {
  const globalCount = snapshot.providers.global.filter((p) => p.enabled).length;
  const localCount = snapshot.providers.local.filter((p) => p.enabled).length;
  if (localCount > 0 && globalCount > 0) {
    return `✓ ${String(localCount)}L+${String(globalCount)}G`;
  }
  if (localCount > 0) {
    return `✓ ${String(localCount)} local`;
  }
  if (globalCount > 0) {
    return `✓ ${String(globalCount)} global`;
  }
  return "○ none";
}

function mcpSummaryBadge(snapshot: SetupSnapshot): string {
  const globalInstalled = snapshot.mcp.global.filter((t) => t.installed).length;
  if (snapshot.mcp.local.installed && globalInstalled > 0) {
    return `✓ local+${String(globalInstalled)}G`;
  }
  if (snapshot.mcp.local.installed) {
    return "✓ .mcp.json";
  }
  if (globalInstalled > 0) {
    return `✓ ${String(globalInstalled)} global`;
  }
  return "○ none";
}

function skillsSummaryBadge(snapshot: SetupSnapshot): string {
  if (snapshot.skills.local.installed && snapshot.skills.global.installed) {
    return "✓ L+G";
  }
  if (snapshot.skills.local.installed) {
    return "✓ local";
  }
  if (snapshot.skills.global.installed) {
    return "✓ global";
  }
  return "○ none";
}

function providerRowsFor(snapshot: SetupSnapshot): readonly ProviderRow[] {
  const configured: ProviderRow[] = [
    ...snapshot.providers.local.map((entry) => ({
      enabled: entry.enabled,
      id: entry.id,
      kind: "configured" as const,
      label: entry.label,
      plugin: entry.plugin,
      ...(entry.sandboxSignedIn === undefined
        ? {}
        : { sandboxSignedIn: entry.sandboxSignedIn }),
      scope: "local" as const,
    })),
    ...snapshot.providers.global.map((entry) => ({
      enabled: entry.enabled,
      id: entry.id,
      kind: "configured" as const,
      label: entry.label,
      plugin: entry.plugin,
      ...(entry.sandboxSignedIn === undefined
        ? {}
        : { sandboxSignedIn: entry.sandboxSignedIn }),
      scope: "global" as const,
    })),
  ];
  const detected: ProviderRow[] = snapshot.providers.detected.map((entry) => ({
    enabled: false,
    id: entry.id,
    kind: "detected" as const,
    label: entry.label,
    plugin: entry.plugin,
    ...(entry.sandboxSignedIn === undefined
      ? {}
      : { sandboxSignedIn: entry.sandboxSignedIn }),
    scope: entry.scope,
    ...(entry.taken === undefined ? {} : { taken: entry.taken }),
  }));
  return [...configured, ...detected];
}

function providerScopeTag(row: ProviderRow, scope: SetupScope): string {
  let base: string;
  if (row.kind === "configured") {
    base = row.scope;
  } else if (row.taken === undefined) {
    base = `detected → ${scope}`;
  } else {
    base = `reserved by ${row.taken}`;
  }
  if (row.sandboxSignedIn === undefined) {
    return base;
  }
  return `${base} · sandbox ${row.sandboxSignedIn ? "signed in" : "not signed in"}`;
}

function mcpTargetDetail(target: McpTargetState): string {
  if (target.error) {
    return `error: ${target.error}`;
  }
  if (target.scope === "local") {
    return "local · .mcp.json";
  }
  if (target.detected) {
    return `global · detected (${target.path})`;
  }
  return `global · not detected (${target.path})`;
}

function listLengthFor(
  section: SetupSection,
  providerCount: number,
  mcpCount: number
): number {
  if (section === "providers") {
    return providerCount;
  }
  if (section === "mcp") {
    return mcpCount;
  }
  if (section === "skills") {
    return 2;
  }
  return 0;
}

function ProvidersSection({
  cursor,
  onSelectIndex,
  rows,
  scope,
  snapshot,
}: {
  readonly cursor: number;
  readonly onSelectIndex: (index: number) => void;
  readonly rows: readonly ProviderRow[];
  readonly scope: SetupScope;
  readonly snapshot: SetupSnapshot;
}) {
  return (
    <box flexDirection="column" gap={1} marginTop={1}>
      <text fg={theme.colors.primary}>
        <strong>Model providers</strong>{" "}
        <span fg={theme.colors.mutedForeground}>
          {`(new additions → ${scope === "global" ? "Global ~/.foundry" : "Local workspace"})`}
        </span>
      </text>
      {rows.length === 0 ? (
        <Text wrapMode="word">
          No providers configured or detected on this machine. Install a
          provider CLI (such as Claude Code, Codex, or Pi) and re-run marbles
          setup.
        </Text>
      ) : (
        <box flexDirection="column">
          {rows.map((row, index) => (
            <SelectableRow
              id={`setup:provider:${row.id}`}
              key={`${row.scope}:${row.id}`}
              onSelect={onSelectIndex}
              selected={cursor === index}
              value={index}
            >
              <text fg={theme.colors.foreground}>
                {`${row.enabled ? "[x]" : "[ ]"} ${row.label} `}
                <span fg={theme.colors.mutedForeground}>
                  {`(${row.id} · ${providerScopeTag(row, scope)})`}
                </span>
              </text>
            </SelectableRow>
          ))}
        </box>
      )}
      {snapshot.providers.unavailable.length > 0 && (
        <box flexDirection="column" marginTop={1}>
          <text fg={theme.colors.mutedForeground}>Unavailable:</text>
          {snapshot.providers.unavailable.map((entry) => (
            <text
              fg={theme.colors.mutedForeground}
              key={entry.id}
              wrapMode="word"
            >
              {`  · ${entry.label}: ${entry.reason}`}
            </text>
          ))}
        </box>
      )}
    </box>
  );
}

function WorkspaceSection({
  draft,
  editing,
  formError,
  onCancelEdit,
  onSubmitForm,
  quitting,
  snapshot,
}: {
  readonly draft: SetupDraft;
  readonly editing: boolean;
  readonly formError?: string;
  readonly onCancelEdit: () => void;
  readonly onSubmitForm: (values: InputValues) => void;
  readonly quitting: boolean;
  readonly snapshot: SetupSnapshot;
}) {
  let body = (
    <box flexDirection="column" gap={1}>
      <Text wrapMode="word">
        No workspace source exists yet. Press c (or Space) to scaffold
        .foundry/marbles/ with index.ts and starter step &quot;{draft.name}
        &quot;, or press e to customize.
      </Text>
    </box>
  );

  if (editing) {
    body = (
      <ArgumentForm
        active={!quitting}
        error={formError}
        fields={WORKSPACE_FIELDS}
        initialValues={{
          instructions: draft.instructions,
          name: draft.name,
        }}
        onCancel={onCancelEdit}
        onSubmit={onSubmitForm}
        parse={parseWorkspace}
        problem={WORKSPACE_PROBLEM}
        submitLabel="Create starter step"
      />
    );
  } else if (snapshot.workspace.hasSource) {
    body = (
      <box flexDirection="column" gap={1}>
        <text fg={theme.colors.accent}>
          ✓ Workspace is configured ({String(snapshot.workspace.files.length)}{" "}
          {snapshot.workspace.files.length === 1 ? "file" : "files"}).
        </text>
        {snapshot.workspace.files.slice(0, 6).map((file) => (
          <text fg={theme.colors.mutedForeground} key={file}>
            {`  · ${file}`}
          </text>
        ))}
        <Text wrapMode="word">
          Existing files are never overwritten. Press c to add a new starter
          step or e to customize its name and instructions.
        </Text>
      </box>
    );
  }

  return (
    <box flexDirection="column" gap={1} marginTop={1}>
      <text fg={theme.colors.primary}>
        <strong>Workspace source</strong>
      </text>
      <text fg={theme.colors.mutedForeground} wrapMode="word">
        {`Location · ${snapshot.workspace.configPath}`}
      </text>
      {body}
    </box>
  );
}

function McpSection({
  cursor,
  onSelectIndex,
  rows,
}: {
  readonly cursor: number;
  readonly onSelectIndex: (index: number) => void;
  readonly rows: readonly McpTargetState[];
}) {
  return (
    <box flexDirection="column" gap={1} marginTop={1}>
      <text fg={theme.colors.primary}>
        <strong>MCP Server</strong>{" "}
        <span fg={theme.colors.mutedForeground}>(marbles mcp over stdio)</span>
      </text>
      <box flexDirection="column">
        {rows.map((target, index) => (
          <SelectableRow
            id={`setup:mcp:${target.id}`}
            key={target.id}
            onSelect={onSelectIndex}
            selected={cursor === index}
            value={index}
          >
            <text fg={theme.colors.foreground}>
              {`${target.installed ? "[x]" : "[ ]"} ${target.label} `}
              <span fg={theme.colors.mutedForeground}>
                {mcpTargetDetail(target)}
              </span>
            </text>
          </SelectableRow>
        ))}
      </box>
      <text fg={theme.colors.mutedForeground} wrapMode="word">
        Existing MCP servers and settings are preserved safely.
      </text>
    </box>
  );
}

function SkillsSection({
  cursor,
  onSelectScope,
  snapshot,
}: {
  readonly cursor: number;
  readonly onSelectScope: (scope: SetupScope) => void;
  readonly snapshot: SetupSnapshot;
}) {
  return (
    <box flexDirection="column" gap={1} marginTop={1}>
      <text fg={theme.colors.primary}>
        <strong>Marbles Skill</strong>{" "}
        <span fg={theme.colors.mutedForeground}>
          ({snapshot.skills.command.join(" ")})
        </span>
      </text>
      <box flexDirection="column">
        <SelectableRow
          id="setup:skills:local"
          onSelect={onSelectScope}
          selected={cursor === 0}
          value="local"
        >
          <text fg={theme.colors.foreground}>
            {`${snapshot.skills.local.installed ? "[x]" : "[ ]"} Local workspace skill `}
            <span fg={theme.colors.mutedForeground}>
              {snapshot.skills.local.installed
                ? `installed (${snapshot.skills.local.paths[0] ?? ""})`
                : "press Space to install locally"}
            </span>
          </text>
        </SelectableRow>
        <SelectableRow
          id="setup:skills:global"
          onSelect={onSelectScope}
          selected={cursor === 1}
          value="global"
        >
          <text fg={theme.colors.foreground}>
            {`${snapshot.skills.global.installed ? "[x]" : "[ ]"} Global user skill (--global) `}
            <span fg={theme.colors.mutedForeground}>
              {snapshot.skills.global.installed
                ? `installed (${snapshot.skills.global.paths[0] ?? ""})`
                : "press Space to install globally"}
            </span>
          </text>
        </SelectableRow>
      </box>
      <text fg={theme.colors.mutedForeground} wrapMode="word">
        Installs the marbles agent skill so coding agents know how to author and
        run Marbles workflows.
      </text>
    </box>
  );
}

function ProviderFooterActions({
  actions,
  onApplyAll,
  onLogoutClaude,
  onStartClaudeLogin,
  onToggleScope,
  scope,
  selectedIsClaude,
  selectedProvider,
}: {
  readonly actions: SetupHubActions;
  readonly onApplyAll: () => void;
  readonly onLogoutClaude: () => void;
  readonly onStartClaudeLogin: () => void;
  readonly onToggleScope: () => void;
  readonly scope: SetupScope;
  readonly selectedIsClaude: boolean;
  readonly selectedProvider: ProviderRow | undefined;
}) {
  return (
    <>
      <Action
        id="setup:apply-all"
        label="a · Add all detected"
        onAction={onApplyAll}
        value="apply-all"
      />
      <Action
        id="setup:scope"
        label={`s · Scope: ${scope}`}
        onAction={onToggleScope}
        value="scope"
      />
      {selectedIsClaude && actions.startClaudeSandboxLogin !== undefined && (
        <Action
          id="setup:claude-sandbox-login"
          label={
            selectedProvider?.sandboxSignedIn
              ? "l · Re-sign in sandbox"
              : "l · Sign in for sandboxes"
          }
          onAction={onStartClaudeLogin}
          value="claude-login"
        />
      )}
      {selectedIsClaude &&
        selectedProvider?.sandboxSignedIn &&
        actions.logoutClaudeSandbox !== undefined && (
          <Action
            id="setup:claude-sandbox-logout"
            label="x · Sign out sandbox"
            onAction={onLogoutClaude}
            value="claude-logout"
          />
        )}
    </>
  );
}

export function SetupHubView({
  initialSnapshot,
  initialSection,
  actions,
  mode,
  onDone,
  onClose,
}: {
  readonly actions: SetupHubActions;
  readonly initialSection?: SetupSection;
  readonly initialSnapshot: SetupSnapshot;
  readonly mode: "onboarding" | "standalone";
  readonly onClose: () => void;
  readonly onDone: (result: { readonly createdDraft?: SetupDraft }) => void;
}) {
  const [snapshot, setSnapshot] = useState<SetupSnapshot>(initialSnapshot);
  const [section, setSection] = useState<SetupSection>(
    () => initialSection ?? initialSectionFor(initialSnapshot, mode)
  );
  const [scope, setScope] = useState<SetupScope>("global");
  const [cursor, setCursor] = useState(0);
  const [statusMessage, setStatusMessage] = useState<string>();
  const [claudeLoginTarget, setClaudeLoginTarget] = useState<
    { readonly providerId?: string } | undefined
  >();
  const [editingWorkspace, setEditingWorkspace] = useState(false);
  const [draft, setDraft] = useState<SetupDraft>(DEFAULT_DRAFT);
  const [createdDraft, setCreatedDraft] = useState<SetupDraft>();
  const [formError, setFormError] = useState<string>();

  const task = useAsyncAction();
  const quit = useQuitGuard(onClose);

  const providerRows = useMemo(() => providerRowsFor(snapshot), [snapshot]);
  const mcpRows: readonly McpTargetState[] = useMemo(
    () => [snapshot.mcp.local, ...snapshot.mcp.global],
    [snapshot]
  );

  const runMutation = useCallback(
    (work: () => Promise<string>) => {
      if (task.busy || quit.quitting) {
        return;
      }
      task.run(async () => {
        try {
          const message = await work();
          setStatusMessage(message);
        } finally {
          const next = await actions.refresh();
          setSnapshot(next);
          const nextLength = listLengthFor(
            section,
            providerRowsFor(next).length,
            1 + next.mcp.global.length
          );
          setCursor((current) =>
            nextLength === 0 ? 0 : Math.min(current, nextLength - 1)
          );
        }
      });
    },
    [actions, quit.quitting, section, task]
  );

  const switchSection = useCallback((next: SetupSection) => {
    setSection(next);
    setCursor(0);
    setEditingWorkspace(false);
    setFormError(undefined);
  }, []);

  const toggleScope = useCallback(() => {
    if (section === "providers") {
      setScope((current) => (current === "global" ? "local" : "global"));
    }
  }, [section]);

  const handleToggleProvider = useCallback(
    (row: ProviderRow) => {
      if (row.taken !== undefined && row.kind === "detected") {
        setStatusMessage(
          `${row.id} is already reserved by workspace ${row.taken}.`
        );
        return;
      }
      const targetScope = row.kind === "configured" ? row.scope : scope;
      runMutation(() =>
        actions.toggleProvider(row.id, !row.enabled, targetScope)
      );
    },
    [actions, runMutation, scope]
  );

  const handleSelectProviderIndex = useCallback(
    (index: number) => {
      setCursor(index);
      const row = providerRows[index];
      if (row !== undefined) {
        handleToggleProvider(row);
      }
    },
    [handleToggleProvider, providerRows]
  );

  const handleApplyAllProviders = useCallback(() => {
    runMutation(() => actions.applyDetectedProviders(scope));
  }, [actions, runMutation, scope]);

  const selectedProvider =
    section === "providers" ? providerRows[cursor] : undefined;
  const selectedIsClaude = selectedProvider?.plugin === "claude-code";

  const handleStartClaudeLogin = useCallback(() => {
    if (!(actions.startClaudeSandboxLogin && selectedIsClaude)) {
      return;
    }
    setClaudeLoginTarget({
      ...(selectedProvider === undefined
        ? {}
        : { providerId: selectedProvider.id }),
    });
  }, [actions.startClaudeSandboxLogin, selectedIsClaude, selectedProvider]);

  const handleLogoutClaude = useCallback(() => {
    const logout = actions.logoutClaudeSandbox;
    if (!(logout && selectedIsClaude && selectedProvider?.sandboxSignedIn)) {
      return;
    }
    runMutation(() => logout(selectedProvider.id));
  }, [
    actions.logoutClaudeSandbox,
    runMutation,
    selectedIsClaude,
    selectedProvider,
  ]);

  const handleClaudeLoginComplete = useCallback(
    (message: string) => {
      setClaudeLoginTarget(undefined);
      setStatusMessage(message);
      task.run(async () => {
        const next = await actions.refresh();
        setSnapshot(next);
      });
    },
    [actions, task]
  );

  const handleClaudeLoginCancel = useCallback(() => {
    setClaudeLoginTarget(undefined);
  }, []);

  const handleScaffoldWorkspace = useCallback(
    (nextDraft: SetupDraft) => {
      runMutation(async () => {
        const message = await actions.scaffoldWorkspace(nextDraft);
        setCreatedDraft(nextDraft);
        setEditingWorkspace(false);
        return message;
      });
    },
    [actions, runMutation]
  );

  const handleScaffoldCurrentDraft = useCallback(() => {
    handleScaffoldWorkspace(draft);
  }, [draft, handleScaffoldWorkspace]);

  const handleStartEditWorkspace = useCallback(() => {
    setEditingWorkspace(true);
  }, []);

  const handleCancelEditWorkspace = useCallback(() => {
    setEditingWorkspace(false);
  }, []);

  const handleWorkspaceFormSubmit = useCallback(
    (values: InputValues) => {
      const nextDraft: SetupDraft = {
        instructions: String(values.instructions ?? ""),
        name: String(values.name ?? ""),
      };
      try {
        renderModule(nextDraft);
        setDraft(nextDraft);
        setFormError(undefined);
        handleScaffoldWorkspace(nextDraft);
      } catch (error) {
        setFormError(error instanceof Error ? error.message : String(error));
      }
    },
    [handleScaffoldWorkspace]
  );

  const handleToggleMcp = useCallback(
    (target: McpTargetState) => {
      runMutation(() =>
        target.installed
          ? actions.removeMcp(target.id)
          : actions.installMcp(target.id)
      );
    },
    [actions, runMutation]
  );

  const handleSelectMcpIndex = useCallback(
    (index: number) => {
      setCursor(index);
      const target = mcpRows[index];
      if (target !== undefined) {
        handleToggleMcp(target);
      }
    },
    [handleToggleMcp, mcpRows]
  );

  const handleInstallSkill = useCallback(
    (targetScope: SetupScope) => {
      setCursor(targetScope === "local" ? 0 : 1);
      runMutation(() => actions.installSkill(targetScope));
    },
    [actions, runMutation]
  );

  const finish = useCallback(() => {
    if (!(task.busy || quit.quitting)) {
      onDone(createdDraft === undefined ? {} : { createdDraft });
    }
  }, [createdDraft, onDone, quit.quitting, task.busy]);

  const triggerSelectedItem = useCallback(() => {
    if (section === "providers") {
      handleSelectProviderIndex(cursor);
    } else if (section === "mcp") {
      handleSelectMcpIndex(cursor);
    } else if (section === "skills") {
      handleInstallSkill(cursor === 0 ? "local" : "global");
    } else {
      handleScaffoldCurrentDraft();
    }
  }, [
    cursor,
    handleInstallSkill,
    handleScaffoldCurrentDraft,
    handleSelectMcpIndex,
    handleSelectProviderIndex,
    section,
  ]);

  const listLength = listLengthFor(
    section,
    providerRows.length,
    mcpRows.length
  );

  const moveCursor = useCallback(
    (delta: number) => {
      if (listLength > 0) {
        setCursor((current) => (current + delta + listLength) % listLength);
      }
    },
    [listLength]
  );

  const handleActionKey = useCallback(
    (name: string): boolean => {
      if (name === "s") {
        toggleScope();
        return true;
      }
      if (name === "a" && section === "providers") {
        handleApplyAllProviders();
        return true;
      }
      if (name === "l" && section === "providers" && selectedIsClaude) {
        handleStartClaudeLogin();
        return true;
      }
      if (
        name === "x" &&
        section === "providers" &&
        selectedIsClaude &&
        selectedProvider?.sandboxSignedIn
      ) {
        handleLogoutClaude();
        return true;
      }
      if (name === "c" && section === "workspace") {
        handleScaffoldCurrentDraft();
        return true;
      }
      if (name === "e" && section === "workspace") {
        handleStartEditWorkspace();
        return true;
      }
      return false;
    },
    [
      handleApplyAllProviders,
      handleLogoutClaude,
      handleScaffoldCurrentDraft,
      handleStartClaudeLogin,
      handleStartEditWorkspace,
      section,
      selectedIsClaude,
      selectedProvider?.sandboxSignedIn,
      toggleScope,
    ]
  );

  useKeyboard((key) => {
    if (
      claudeLoginTarget !== undefined ||
      quit.handleKey(key) ||
      task.busy ||
      editingWorkspace
    ) {
      return;
    }
    const nextSection = SECTION_KEYS[key.name];
    if (nextSection !== undefined) {
      switchSection(nextSection);
      return;
    }
    if (handleActionKey(key.name)) {
      return;
    }
    switch (key.name) {
      case "q":
        quit.ask();
        break;
      case "up":
      case "k":
        moveCursor(-1);
        break;
      case "down":
      case "j":
        moveCursor(1);
        break;
      case "space":
        key.preventDefault();
        triggerSelectedItem();
        break;
      case "enter":
      case "return":
        key.preventDefault();
        finish();
        break;
      case "escape":
        finish();
        break;
      default:
        break;
    }
  });

  const tabs: readonly {
    readonly badge: string;
    readonly key: SetupSection;
    readonly label: string;
  }[] = [
    {
      badge: providerSummaryBadge(snapshot),
      key: "providers",
      label: "1 Providers",
    },
    {
      badge: snapshot.workspace.hasSource ? "✓ ready" : "○ none",
      key: "workspace",
      label: "2 Workspace",
    },
    {
      badge: mcpSummaryBadge(snapshot),
      key: "mcp",
      label: "3 MCP",
    },
    {
      badge: skillsSummaryBadge(snapshot),
      key: "skills",
      label: "4 Skills",
    },
  ];

  return (
    <SetupFlow
      footer={
        <box flexDirection="column" gap={0} marginTop={1}>
          {task.error && (
            <text fg={theme.colors.error} wrapMode="word">
              {task.error}
            </text>
          )}
          {!task.error && statusMessage && (
            <text fg={theme.colors.accent} wrapMode="word">
              {statusMessage}
            </text>
          )}
          <box flexDirection="row" flexWrap="wrap" gap={2} marginTop={1}>
            {task.busy ? (
              <Text>Applying…</Text>
            ) : (
              <>
                <Action
                  active
                  id="setup:done"
                  label={
                    mode === "onboarding"
                      ? "Enter · Continue to dashboard"
                      : "Enter · Done"
                  }
                  onAction={finish}
                  value="done"
                />
                {section === "providers" && (
                  <ProviderFooterActions
                    actions={actions}
                    onApplyAll={handleApplyAllProviders}
                    onLogoutClaude={handleLogoutClaude}
                    onStartClaudeLogin={handleStartClaudeLogin}
                    onToggleScope={toggleScope}
                    scope={scope}
                    selectedIsClaude={selectedIsClaude}
                    selectedProvider={selectedProvider}
                  />
                )}
                {section === "workspace" && !editingWorkspace && (
                  <>
                    <Action
                      id="setup:scaffold"
                      label="c · Create starter"
                      onAction={handleScaffoldCurrentDraft}
                      value="scaffold"
                    />
                    <Action
                      id="setup:edit-workspace"
                      label="e · Customize step"
                      onAction={handleStartEditWorkspace}
                      value="edit"
                    />
                  </>
                )}
                <text fg={theme.colors.mutedForeground}>
                  1-4 sections · Space toggle · q quit
                </text>
              </>
            )}
          </box>
        </box>
      }
      maxHeight={34}
      overlay={
        claudeLoginTarget !== undefined &&
        actions.startClaudeSandboxLogin !== undefined ? (
          <ClaudeSandboxLoginDialog
            onCancel={handleClaudeLoginCancel}
            onComplete={handleClaudeLoginComplete}
            {...(claudeLoginTarget.providerId === undefined
              ? {}
              : { providerId: claudeLoginTarget.providerId })}
            startLogin={actions.startClaudeSandboxLogin}
          />
        ) : (
          quit.quitting && (
            <QuitDialog onCancel={quit.cancel} onConfirm={onClose} />
          )
        )
      }
      title="Setup Hub"
    >
      <box flexDirection="column" gap={1}>
        <text fg={theme.colors.mutedForeground} wrapMode="word">
          {`Workspace · ${snapshot.workspace.root}`}
        </text>

        <box columnGap={2} flexDirection="row" flexWrap="wrap" rowGap={0}>
          {tabs.map((tab) => (
            <Action
              active={section === tab.key}
              id={`setup:tab:${tab.key}`}
              key={tab.key}
              label={`${tab.label} (${tab.badge})`}
              onAction={switchSection}
              value={tab.key}
            />
          ))}
        </box>

        {section === "providers" && (
          <ProvidersSection
            cursor={cursor}
            onSelectIndex={handleSelectProviderIndex}
            rows={providerRows}
            scope={scope}
            snapshot={snapshot}
          />
        )}

        {section === "workspace" && (
          <WorkspaceSection
            draft={draft}
            editing={editingWorkspace}
            formError={formError}
            onCancelEdit={handleCancelEditWorkspace}
            onSubmitForm={handleWorkspaceFormSubmit}
            quitting={quit.quitting}
            snapshot={snapshot}
          />
        )}

        {section === "mcp" && (
          <McpSection
            cursor={cursor}
            onSelectIndex={handleSelectMcpIndex}
            rows={mcpRows}
          />
        )}

        {section === "skills" && (
          <SkillsSection
            cursor={cursor}
            onSelectScope={handleInstallSkill}
            snapshot={snapshot}
          />
        )}
      </box>
    </SetupFlow>
  );
}
