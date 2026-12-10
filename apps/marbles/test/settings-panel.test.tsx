import { afterEach, expect, test } from "vitest";
import { SettingsBlock } from "~/components/blocks/settings-panel";
import type { DashboardSnapshot } from "~/model/dashboard";
import type {
  ProviderSettingAction,
  SettingsChange,
  SettingsScope,
  SettingsSnapshot,
  ThemeName,
  WorkspaceConfigSnapshot,
} from "~/model/settings";
import { settingsView } from "~/tui/theme";
import { DashboardView } from "~/tui/views/dashboard";
import { click, mount, press, unmount } from "./helpers/render";

afterEach(unmount);

const ignore = () => undefined;

const SAMPLE_WORKSPACE_CONFIG: WorkspaceConfigSnapshot = {
  configPath: "/repo/.foundry/marbles",
  indexPath: "/repo/.foundry/marbles/index.ts",
  pools: ["default", "review"],
  profile: "custom",
  sandbox: "custom",
  sourceKind: "directory",
  workspaceName: "demo-app",
  worktree: "on",
};

const SAMPLE_PROVIDERS = [
  {
    enabled: true,
    id: "codex",
    label: "Codex",
    status: "configured" as const,
  },
  {
    enabled: false,
    id: "pi",
    label: "Pi",
    status: "configured" as const,
  },
  {
    enabled: false,
    id: "claude-code",
    label: "Claude Code",
    status: "detected" as const,
  },
  {
    enabled: false,
    id: "gemini",
    label: "Gemini",
    status: "detected" as const,
  },
];

function makeView(overrides: Partial<SettingsSnapshot> = {}) {
  return settingsView({
    path: "~/.foundry/marbles/settings.json",
    theme: "dark",
    ...overrides,
  });
}

function makeSnapshot(settings: SettingsSnapshot): DashboardSnapshot {
  return {
    definitions: [],
    feed: [],
    mode: "live",
    runs: [],
    settings,
    status: "ready",
    triggers: [],
    workspace: "demo-app",
    workspaceConfig: settings.workspaceConfig,
    workspaceId: "ws-demo",
  };
}

test("renders presentational Global and Workspace scopes, problem banner, and dispatches callbacks", async () => {
  const actions: ProviderSettingAction[] = [];
  const scopes: SettingsScope[] = [];
  const themes: ThemeName[] = [];
  const view = makeView({
    problem: "Settings file is not valid JSON; using defaults",
    providers: SAMPLE_PROVIDERS,
    workspaceConfig: SAMPLE_WORKSPACE_CONFIG,
  });

  const recordAction = (action: ProviderSettingAction) => {
    actions.push(action);
  };
  const recordScope = (scope: SettingsScope) => {
    scopes.push(scope);
  };
  const recordTheme = (theme: ThemeName) => {
    themes.push(theme);
  };

  const globalUi = await mount(
    <SettingsBlock
      onProviderAction={recordAction}
      onScope={recordScope}
      onTheme={recordTheme}
      scope="global"
      selectedProvider={1}
      settings={view}
    />,
    { height: 34, width: 76 }
  );

  const globalFrame = globalUi.captureCharFrame();
  expect(globalFrame, "shows Global and Workspace scope tabs").toContain(
    "Workspace (demo-app)"
  );
  expect(globalFrame, "shows configured providers").toContain("Codex (codex)");
  expect(globalFrame, "highlights selected provider").toContain("› Pi (pi)");
  expect(globalFrame, "shows detected providers").toContain(
    "Detected: Claude Code, Gemini"
  );
  expect(globalFrame, "shows theme header in Global scope").toContain(
    "Theme: Dark"
  );
  expect(globalFrame, "shows problem banner in Global scope").toContain(
    "Settings file is not valid JSON; using defaults"
  );

  await click(globalUi, "provider:toggle:codex");
  await click(globalUi, "provider:toggle:pi");
  await click(globalUi, "provider:setup-detected");
  await click(globalUi, "settings:scope:workspace");
  expect(actions, "provider actions dispatched from Global scope").toEqual([
    { id: "codex", kind: "disable" },
    { id: "pi", kind: "enable" },
    { kind: "setup-detected" },
  ]);
  expect(scopes, "scope callback dispatched on tab click").toEqual([
    "workspace",
  ]);
  expect(themes, "theme unchanged until clicked").toEqual([]);

  await unmount();

  const workspaceUi = await mount(
    <SettingsBlock onScope={recordScope} scope="workspace" settings={view} />,
    { height: 28, width: 76 }
  );

  const workspaceFrame = workspaceUi.captureCharFrame();
  expect(workspaceFrame, "shows index.ts path").toContain(
    "/repo/.foundry/marbles/index.ts"
  );
  expect(workspaceFrame, "shows sandbox policy").toContain("Sandbox: custom");
  expect(workspaceFrame, "shows worktree policy").toContain("Worktree: on");
  expect(workspaceFrame, "shows profile").toContain("Profile: custom");
  expect(workspaceFrame, "shows pools").toContain("Pools: default, review");
  expect(workspaceFrame, "shows read-only hint").toContain(
    "Edit index.ts to change workspace config. Press Tab for Global settings"
  );
  expect(workspaceFrame, "shows problem banner in Workspace scope").toContain(
    "Settings file is not valid JSON; using defaults"
  );
});

test("shows accurate workspace config source for missing index, standalone file, alternate index, and non-index defaults", async () => {
  const missingIndex = makeView({
    providers: [],
    workspaceConfig: {
      configPath: "/repo/.foundry/marbles",
      indexPath: null,
      pools: [],
      profile: "default",
      sandbox: "off",
      sourceKind: "directory",
      workspaceName: "fresh-app",
      worktree: "off",
    },
  });

  const workspaceUi = await mount(
    <SettingsBlock scope="workspace" settings={missingIndex} />,
    { height: 26, width: 76 }
  );
  const workspaceFrame = workspaceUi.captureCharFrame();
  expect(
    workspaceFrame,
    "falls back to configPath when indexPath is null"
  ).toContain("/repo/.foundry/marbles");
  expect(workspaceFrame, "notes index.ts is not created yet").toContain(
    "index.ts is not created yet"
  );
  expect(workspaceFrame, "shows off policies and default pools").toContain(
    "Pools: default"
  );

  await unmount();

  const standalone = makeView({
    workspaceConfig: {
      configPath: "/repo/marbles.config.ts",
      defaultsFile: "/repo/marbles.config.ts",
      indexPath: null,
      pools: [],
      profile: "default",
      sandbox: "on",
      sourceKind: "file",
      workspaceName: "single-file",
      worktree: "off",
    },
  });
  const standaloneUi = await mount(
    <SettingsBlock scope="workspace" settings={standalone} />,
    { height: 26, width: 76 }
  );
  const standaloneFrame = standaloneUi.captureCharFrame();
  expect(standaloneFrame, "shows standalone file path").toContain(
    "/repo/marbles.config.ts"
  );
  expect(
    standaloneFrame,
    "does not claim index.ts is missing for standalone file"
  ).not.toContain("index.ts is not created yet");
  expect(standaloneFrame, "points edit hint to marbles.config.ts").toContain(
    "Edit marbles.config.ts to change workspace config."
  );

  await unmount();

  const alternateIndex = makeView({
    workspaceConfig: {
      configPath: "/repo/.foundry/marbles",
      indexPath: "/repo/.foundry/marbles/index.mts",
      pools: [],
      profile: "default",
      sandbox: "off",
      sourceKind: "directory",
      workspaceName: "mts-app",
      worktree: "on",
    },
  });
  const altUi = await mount(
    <SettingsBlock scope="workspace" settings={alternateIndex} />,
    { height: 26, width: 76 }
  );
  expect(
    altUi.captureCharFrame(),
    "points edit hint to alternate index filename"
  ).toContain("Edit index.mts to change workspace config.");

  await unmount();

  const nonIndexDefaults = makeView({
    workspaceConfig: {
      configPath: "/repo/.foundry/marbles",
      defaultsFile: "/repo/.foundry/marbles/defaults.ts",
      indexPath: null,
      pools: [],
      profile: "default",
      sandbox: "off",
      sourceKind: "directory",
      workspaceName: "custom-defaults",
      worktree: "on",
    },
  });
  const nonIndexUi = await mount(
    <SettingsBlock scope="workspace" settings={nonIndexDefaults} />,
    { height: 26, width: 76 }
  );
  const nonIndexFrame = nonIndexUi.captureCharFrame();
  expect(nonIndexFrame, "shows declaring module path").toContain(
    "/repo/.foundry/marbles/defaults.ts"
  );
  expect(
    nonIndexFrame,
    "names declaring module when index is absent"
  ).toContain("Execution defaults come from defaults.ts (no index.ts yet).");
  expect(nonIndexFrame, "points edit hint to defaults.ts").toContain(
    "Edit defaults.ts to change workspace config."
  );

  await unmount();

  const globalUi = await mount(
    <SettingsBlock scope="global" settings={missingIndex} />,
    { height: 26, width: 76 }
  );
  expect(
    globalUi.captureCharFrame(),
    "shows empty provider fallback"
  ).toContain("No providers configured or detected.");
});

test("routes Settings keyboard commands through the pure reducer and single command table", async () => {
  const changes: SettingsChange[] = [];
  const snapshot = makeSnapshot({
    path: "~/.foundry/marbles/settings.json",
    providers: SAMPLE_PROVIDERS,
    theme: "dark",
    workspaceConfig: SAMPLE_WORKSPACE_CONFIG,
  });

  const recordSettings = (change: SettingsChange) => {
    changes.push(change);
    return Promise.resolve();
  };

  const ui = await mount(
    <DashboardView
      onClose={ignore}
      onSettings={recordSettings}
      snapshot={snapshot}
    />,
    { height: 34, width: 100 }
  );

  await press(ui, "S");
  expect(ui.captureCharFrame(), "opens Settings in Global scope").toContain(
    "› Codex (codex)"
  );

  await press(ui, "ARROW_DOWN");
  expect(changes, "down arrow changes theme in Global scope").toEqual([
    { theme: "light" },
  ]);

  changes.length = 0;
  await press(ui, "p");
  await press(ui, "]");
  expect(ui.captureCharFrame(), "] advances selected provider").toContain(
    "› Pi (pi)"
  );
  await press(ui, "p");
  await press(ui, "]");
  expect(
    ui.captureCharFrame(),
    "] highlights detected group as a single selectable stop"
  ).toContain("› Detected: Claude Code, Gemini");
  await press(ui, "p");
  await press(ui, "]");
  expect(
    ui.captureCharFrame(),
    "] wraps directly back to first configured provider without extra stops"
  ).toContain("› Codex (codex)");
  await press(ui, "[");
  await press(ui, "[");
  expect(ui.captureCharFrame(), "[ moves selected provider back").toContain(
    "› Pi (pi)"
  );
  expect(changes, "p dispatches enable, disable, and setup-detected").toEqual([
    { providerAction: { id: "codex", kind: "disable" } },
    { providerAction: { id: "pi", kind: "enable" } },
    { providerAction: { kind: "setup-detected" } },
  ]);

  changes.length = 0;
  await press(ui, "TAB");
  const workspaceFrame = ui.captureCharFrame();
  expect(workspaceFrame, "Tab switches to Workspace scope").toContain(
    "Sandbox: custom"
  );

  await press(ui, "ARROW_DOWN");
  await press(ui, "ARROW_UP");
  await press(ui, "p");
  expect(
    changes,
    "arrows and p do nothing in read-only Workspace scope"
  ).toEqual([]);

  await press(ui, "TAB");
  await press(ui, "ARROW_DOWN");
  expect(
    changes,
    "Tab returns to Global scope where arrows change theme again"
  ).toEqual([{ theme: "light" }]);

  await unmount();

  const shortUi = await mount(
    <DashboardView
      onClose={ignore}
      onSettings={recordSettings}
      snapshot={snapshot}
    />,
    { height: 14, width: 100 }
  );
  await press(shortUi, "S");
  await press(shortUi, "]");
  expect(
    shortUi.captureCharFrame(),
    "navigating providers on a short terminal brings the selected provider into view"
  ).toContain("› Pi (pi)");
});
