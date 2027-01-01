import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { afterEach, expect, test } from "vitest";
import type { SetupScope, SetupSnapshot } from "~/setup/types";
import { type SetupHubActions, SetupHubView } from "~/tui/views/setup";
import type { SetupDraft } from "~/workspace/templates";

let ui: Awaited<ReturnType<typeof testRender>>;

afterEach(async () => {
  await act(async () => ui?.renderer.destroy());
});

async function flush() {
  await act(async () => ui.flush());
  await act(async () => ui.flush());
}

async function press(key: string) {
  await act(async () => {
    if (key === "enter") {
      ui.mockInput.pressEnter();
    } else if (key === "escape") {
      ui.mockInput.pressEscape();
    } else if (key === "space") {
      ui.mockInput.pressKey(" ");
    } else {
      ui.mockInput.pressKey(key);
    }
  });
  await flush();
}

function makeSnapshot(overrides?: Partial<SetupSnapshot>): SetupSnapshot {
  return {
    marblesDir: "/home/user/.foundry/marbles",
    mcp: {
      global: [
        {
          detected: true,
          format: "json",
          id: "claude-code",
          installed: false,
          label: "Claude Code",
          path: "/home/user/.claude.json",
          scope: "global",
        },
      ],
      local: {
        detected: true,
        format: "json",
        id: "local",
        installed: false,
        label: "Workspace (.mcp.json)",
        path: "/repo/.mcp.json",
        scope: "local",
      },
    },
    providers: {
      activeScope: "none",
      claudeSandboxSignedIn: false,
      configured: false,
      detected: [
        {
          id: "codex",
          label: "Codex",
          plugin: "codex",
          scope: "global",
        },
      ],
      dismissedOffers: [],
      global: [],
      hasActiveProvider: false,
      hasUnreviewedDetected: true,
      local: [],
      setupComplete: false,
      unavailable: [
        {
          id: "pi",
          label: "Pi",
          reason: "pi CLI not on PATH",
        },
      ],
    },
    settingsPath: "/home/user/.foundry/marbles/settings.json",
    skills: {
      command: [
        "npx",
        "skills",
        "add",
        "Francois-Esquire/foundry",
        "--skill",
        "marbles",
      ],
      global: { installed: false, paths: [], scope: "global" },
      installed: false,
      local: { installed: false, paths: [], scope: "local" },
    },
    workspace: {
      configPath: "/repo/.foundry/marbles",
      files: [],
      hasIndex: false,
      hasSource: false,
      recorded: false,
      recordedConfig: null,
      root: "/repo",
      workspaceId: "abc123",
    },
    ...overrides,
  };
}

test("SetupHubView navigates all 4 sections, switches scope, mutates state, and completes cleanly", async () => {
  let state = makeSnapshot();
  const events: string[] = [];
  let finished: { readonly createdDraft?: SetupDraft } | undefined;

  const actions: SetupHubActions = {
    applyDetectedProviders: (scope: SetupScope) => {
      events.push(`apply-providers:${scope}`);
      state = {
        ...state,
        providers: {
          ...state.providers,
          activeScope: scope,
          configured: true,
          detected: [],
          global:
            scope === "global"
              ? [
                  {
                    enabled: true,
                    id: "codex",
                    label: "Codex",
                    plugin: "codex",
                    scope: "global",
                  },
                ]
              : [],
          hasActiveProvider: true,
          local:
            scope === "local"
              ? [
                  {
                    enabled: true,
                    id: "codex",
                    label: "Codex",
                    plugin: "codex",
                    scope: "local",
                  },
                ]
              : [],
        },
      };
      return Promise.resolve(`Saved codex (${scope}).`);
    },
    installMcp: (targetId) => {
      events.push(`install-mcp:${targetId}`);
      if (targetId === "local") {
        state = {
          ...state,
          mcp: {
            ...state.mcp,
            local: { ...state.mcp.local, installed: true },
          },
        };
      }
      return Promise.resolve(`Configured MCP (${targetId}).`);
    },
    installSkill: (scope) => {
      events.push(`install-skill:${scope}`);
      state = {
        ...state,
        skills: {
          ...state.skills,
          installed: true,
          local:
            scope === "local"
              ? {
                  installed: true,
                  paths: ["/repo/.agents/skills/marbles"],
                  scope: "local",
                }
              : state.skills.local,
        },
      };
      return Promise.resolve(`Installed skill (${scope}).`);
    },
    refresh: () => Promise.resolve(state),
    removeMcp: (targetId) => {
      events.push(`remove-mcp:${targetId}`);
      return Promise.resolve(`Removed MCP (${targetId}).`);
    },
    scaffoldWorkspace: (draft) => {
      events.push(`scaffold:${draft.name}`);
      state = {
        ...state,
        workspace: {
          ...state.workspace,
          files: [
            ".foundry/marbles/index.ts",
            `.foundry/marbles/${draft.name}.ts`,
          ],
          hasIndex: true,
          hasSource: true,
        },
      };
      return Promise.resolve(`Created starter step "${draft.name}".`);
    },
    toggleProvider: (id, enabled, scope) => {
      events.push(`toggle-provider:${id}:${String(enabled)}:${scope}`);
      return Promise.resolve(`Toggled ${id}.`);
    },
  };

  const noop = () => undefined;
  const handleDone = (result: { readonly createdDraft?: SetupDraft }) => {
    finished = result;
  };

  ui = await testRender(
    <SetupHubView
      actions={actions}
      initialSnapshot={state}
      mode="onboarding"
      onClose={noop}
      onDone={handleDone}
    />,
    { exitOnCtrlC: false, height: 36, kittyKeyboard: true, width: 100 }
  );
  await flush();

  // Providers tab is active initially
  expect(ui.captureCharFrame()).toContain("Setup Hub");
  expect(ui.captureCharFrame()).toContain("Codex");
  expect(ui.captureCharFrame()).toContain("Global ~/.foundry");

  // Switch scope to local, then add all detected
  await press("s");
  expect(ui.captureCharFrame()).toContain("Local workspace");
  await press("a");
  expect(events).toContain("apply-providers:local");
  expect(ui.captureCharFrame()).toContain("Saved codex (local).");

  // Switch to Workspace tab (2) and scaffold starter
  await press("2");
  expect(ui.captureCharFrame()).toContain("Workspace source");
  await press("c");
  expect(events).toContain("scaffold:hello");
  expect(ui.captureCharFrame()).toContain("Workspace is configured");

  // Switch to MCP tab (3) and toggle local .mcp.json
  await press("3");
  expect(ui.captureCharFrame()).toContain("Workspace (.mcp.json)");
  await press("space");
  expect(events).toContain("install-mcp:local");
  expect(ui.captureCharFrame()).toContain("✓ .mcp.json");

  // Switch to Skills tab (4) and install local skill
  await press("4");
  expect(ui.captureCharFrame()).toContain("Local workspace skill");
  await press("space");
  expect(events).toContain("install-skill:local");
  expect(ui.captureCharFrame()).toContain("✓ local");

  // Press Enter to continue to dashboard
  await press("enter");
  expect(finished?.createdDraft?.name).toBe("hello");
});

test("SetupHubView refreshes snapshot even when a mutation partially fails", async () => {
  let state = makeSnapshot();
  let refreshed = 0;

  const actions: SetupHubActions = {
    applyDetectedProviders: () => {
      // Simulate partial write before conflict error
      state = {
        ...state,
        providers: {
          ...state.providers,
          activeScope: "global",
          configured: true,
          detected: [],
          global: [
            {
              enabled: true,
              id: "codex",
              label: "Codex",
              plugin: "codex",
              scope: "global",
            },
          ],
          hasActiveProvider: true,
        },
      };
      return Promise.reject(new Error("Partial provider conflict"));
    },
    installMcp: () => Promise.resolve("ok"),
    installSkill: () => Promise.resolve("ok"),
    refresh: () => {
      refreshed += 1;
      return Promise.resolve(state);
    },
    removeMcp: () => Promise.resolve("ok"),
    scaffoldWorkspace: () => Promise.resolve("ok"),
    toggleProvider: () => Promise.resolve("ok"),
  };

  const noop = () => undefined;
  ui = await testRender(
    <SetupHubView
      actions={actions}
      initialSnapshot={state}
      mode="standalone"
      onClose={noop}
      onDone={noop}
    />,
    { exitOnCtrlC: false, height: 36, kittyKeyboard: true, width: 100 }
  );
  await flush();

  await press("a");
  expect(refreshed).toBe(1);
  expect(ui.captureCharFrame()).toContain("Partial provider conflict");
  expect(ui.captureCharFrame()).toContain("✓ 1 global");
});
