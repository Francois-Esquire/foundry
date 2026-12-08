import { afterEach, expect, test } from "vitest";
import { SettingsBlock } from "~/components/blocks/settings-panel";
import type {
  SettingsChange,
  SettingsSnapshot,
  ThemeName,
} from "~/model/settings";
import { settingsView } from "~/tui/theme";
import { click, mount, unmount } from "./helpers/render";

afterEach(unmount);

const ignore = () => undefined;

function makeView(overrides: Partial<SettingsSnapshot> = {}) {
  return settingsView({
    path: "~/.foundry/marbles/settings.json",
    theme: "dark",
    ...overrides,
  });
}

test("switches between Workspace and Global scopes and dispatches workspace, default, and provider actions", async () => {
  const changes: SettingsChange[] = [];
  const view = makeView({
    defaults: { sandbox: true },
    providers: [
      {
        enabled: true,
        id: "codex",
        label: "Codex",
        status: "configured",
      },
      {
        enabled: false,
        id: "pi",
        label: "Pi",
        status: "configured",
      },
      {
        enabled: false,
        id: "claude-code",
        label: "Claude Code",
        status: "detected",
      },
    ],
    workspaceConfig: {
      configPath: "/repo/.foundry/marbles",
      editable: true,
      exists: true,
      indexPath: "/repo/.foundry/marbles/index.ts",
      sandbox: { source: "global", value: true },
      workspaceName: "demo-app",
      worktree: { source: "workspace", value: true },
    },
  });

  const recordChange = (change: SettingsChange) => {
    changes.push(change);
  };
  const recordTheme = (theme: ThemeName) => {
    changes.push({ theme });
  };
  const ui = await mount(
    <SettingsBlock
      onSettingsChange={recordChange}
      onTheme={recordTheme}
      settings={view}
    />,
    { height: 34, width: 72 }
  );

  const workspaceFrame = ui.captureCharFrame();
  expect(
    workspaceFrame,
    "defaults to Workspace scope when workspaceConfig exists"
  ).toContain("Workspace (demo-app)");
  expect(workspaceFrame, "shows index.ts path").toContain(
    "/repo/.foundry/marbles/index.ts"
  );
  expect(workspaceFrame, "shows global provenance for sandbox").toContain(
    "Sandbox: On (inherited from Global)"
  );
  expect(workspaceFrame, "shows workspace provenance for worktree").toContain(
    "Worktree: On (override in index.ts)"
  );
  expect(workspaceFrame, "notes global home for providers and theme").toContain(
    "Providers and theme live in Global settings."
  );

  await click(ui, "workspace-config:sandbox:off");
  await click(ui, "workspace-config:worktree:inherit");
  expect(changes, "workspace config actions").toEqual([
    { workspaceConfig: { sandbox: false } },
    { workspaceConfig: { worktree: "inherit" } },
  ]);

  changes.length = 0;
  await click(ui, "settings:scope:global");
  const globalFrame = ui.captureCharFrame();
  expect(globalFrame, "shows configured providers").toContain("Codex (codex)");
  expect(globalFrame, "shows detected providers").toContain(
    "Detected: Claude Code"
  );
  expect(globalFrame, "shows inherited workspace defaults").toContain(
    "Inherited workspace defaults"
  );
  expect(globalFrame, "keeps theme header in Global scope").toContain(
    "Theme: Dark"
  );

  await click(ui, "provider:toggle:codex");
  await click(ui, "provider:toggle:pi");
  await click(ui, "provider:setup-detected");
  await click(ui, "global-default:sandbox:default");
  await click(ui, "global-default:worktree:on");
  expect(changes, "global provider and default actions").toEqual([
    { providerAction: { id: "codex", kind: "disable" } },
    { providerAction: { id: "pi", kind: "enable" } },
    { providerAction: { kind: "setup-detected" } },
    { defaults: { sandbox: null } },
    { defaults: { worktree: true } },
  ]);
});

test("shows non-editable workspace reasons, creation hints, and empty-provider fallback", async () => {
  const nonEditable = makeView({
    workspaceConfig: {
      configPath: "/repo/workflow.ts",
      editable: false,
      editableReason:
        "Single-file sources do not have a workspace index.ts config file.",
      exists: false,
      indexPath: null,
      sandbox: { source: "default", value: false },
      workspaceName: "single-file",
      worktree: { source: "default", value: false },
    },
  });

  const ui = await mount(
    <SettingsBlock onSettingsChange={ignore} settings={nonEditable} />,
    { height: 28, width: 72 }
  );
  const frame = ui.captureCharFrame();
  expect(frame, "shows editableReason").toContain(
    "Single-file sources do not have a workspace index.ts config file."
  );
  expect(frame, "shows default provenance").toContain("Sandbox: Off (default)");
  expect(frame, "hides edit actions when not editable").not.toContain(
    "Inherit (Global)"
  );

  await click(ui, "settings:scope:global");
  expect(ui.captureCharFrame(), "shows empty provider fallback").toContain(
    "No providers configured or detected."
  );

  const missingIndex = makeView({
    workspaceConfig: {
      configPath: "/repo/.foundry/marbles",
      editable: true,
      exists: false,
      indexPath: "/repo/.foundry/marbles/index.ts",
      sandbox: { source: "default", value: false },
      workspaceName: "fresh-app",
      worktree: { source: "default", value: false },
    },
  });

  const freshUi = await mount(
    <SettingsBlock onSettingsChange={ignore} settings={missingIndex} />,
    { height: 28, width: 72 }
  );
  expect(
    freshUi.captureCharFrame(),
    "notes index.ts will be created on edit"
  ).toContain("will be created on edit");
});
