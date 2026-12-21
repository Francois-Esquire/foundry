import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { RunSnapshot } from "~/model/dashboard";
import type { SetupSnapshot } from "~/setup/types";
import { ConfigErrorView } from "~/tui/views/config-error";
import { OnboardingWizardView } from "~/tui/views/onboarding-wizard";
import type { SetupHubActions } from "~/tui/views/setup";
import { WizardOverlay } from "~/tui/views/wizard";
import { runContext } from "~/wizard/context";
import {
  flush,
  frameWith,
  mount,
  press,
  type Rendered,
  unmount,
} from "./helpers/render";

afterEach(unmount);

async function pressEnter(ui: Rendered) {
  await act(async () => ui.mockInput.pressEnter());
  await flush(ui);
}

async function pressEscape(ui: Rendered) {
  await act(async () => ui.mockInput.pressEscape());
  await flush(ui);
}

const failedRun: RunSnapshot = {
  definitionId: "deploy",
  elapsed: "1s",
  error: "push rejected: token=abcd1234efgh",
  id: "run-42",
  logs: [],
  name: "deploy",
  started: "now",
  status: "failed",
  steps: [],
};

function freshSetup(): SetupSnapshot {
  return {
    mcp: {
      global: [],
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
      configured: false,
      detected: [
        {
          id: "codex",
          label: "Codex",
          plugin: "codex",
          scope: "global",
          settings: { apiKey: "sk-detectedsecretvalue123" },
        },
      ],
      dismissedOffers: [],
      global: [],
      hasActiveProvider: false,
      hasUnreviewedDetected: true,
      local: [],
      setupComplete: false,
      unavailable: [],
    },
    settingsPath: "/state/settings.json",
    skills: {
      command: [],
      global: { installed: false, paths: [], scope: "global" },
      installed: true,
      local: { installed: false, paths: [], scope: "local" },
    },
    state: "/state",
    workspace: {
      configPath: "/repo/.foundry/marbles",
      files: [],
      hasIndex: false,
      hasSource: false,
      recorded: false,
      recordedConfig: null,
      root: "/repo",
      workspaceId: "ws",
    },
  };
}

it("explains a failed run and runs nothing until the operator approves", async () => {
  const launch = vi
    .fn<(name: string) => Promise<string>>()
    .mockRejectedValueOnce(new Error("pool is full"))
    .mockResolvedValueOnce("Started deploy · run-43");
  const onClose = vi.fn();
  const ui = await mount(
    <WizardOverlay
      context={runContext(failedRun)}
      effects={{ launch }}
      onClose={onClose}
    />
  );
  const frame = await frameWith(ui, "Proposals");
  expect(frame, "observed").toContain("Observed");
  expect(frame, "inferred").toContain("Inferred · not verified");
  expect(frame, "secret hidden").not.toContain("abcd1234efgh");
  expect(frame, "no agent without a connection").not.toContain(
    "second opinion"
  );
  expect(frame, "rerun offered").toContain("Run `deploy` again");

  await pressEnter(ui);
  expect(launch, "Enter does not approve").not.toHaveBeenCalled();

  await press(ui, "y");
  expect(await frameWith(ui, "pool is full"), "failure shown").toContain(
    "pool is full"
  );
  expect(launch, "launched once").toHaveBeenCalledTimes(1);

  await press(ui, "y");
  expect(
    await frameWith(ui, "Started deploy"),
    "second explicit approval"
  ).toContain("Started deploy");
  expect(launch, "only on approval").toHaveBeenCalledTimes(2);

  await pressEscape(ui);
  expect(onClose, "Esc dismisses").toHaveBeenCalledTimes(1);
});

it("diagnoses a load failure inline and closes only once dismissed", async () => {
  const onClose = vi.fn();
  const ui = await mount(
    <ConfigErrorView
      message='Error: a.ts: unknown pool "review" (apiKey: "zzzzzzzzzz")'
      onClose={onClose}
      secrets={["zzzzzzzzzz"]}
      workspace="/repo"
    />
  );
  const frame = await frameWith(ui, "Declare pool");
  expect(frame, "diagnosis").toContain('Declare pool "review"');
  expect(frame, "manual steps").toContain("pools: { review: 1 }");
  expect(frame, "redacted").not.toContain("zzzzzzzzzz");

  await pressEscape(ui);
  expect(onClose, "Esc dismisses the Wizard first").not.toHaveBeenCalled();
  const plain = await frameWith(ui, "unknown pool");
  expect(plain, "message kept").not.toContain("Declare pool");
  expect(plain, "still redacted").not.toContain("zzzzzzzzzz");

  await pressEscape(ui);
  expect(onClose, "then Esc closes").toHaveBeenCalledTimes(1);
});

function hubActions(overrides: Partial<SetupHubActions> = {}): SetupHubActions {
  return {
    applyDetectedProviders: vi.fn(() => Promise.resolve("Enabled Codex.")),
    installMcp: vi.fn(() => Promise.resolve("")),
    installSkill: vi.fn(() => Promise.resolve("")),
    refresh: vi.fn(() => Promise.resolve(freshSetup())),
    removeMcp: vi.fn(() => Promise.resolve("")),
    scaffoldWorkspace: vi.fn(() => Promise.resolve("Created.")),
    toggleProvider: vi.fn(() => Promise.resolve("")),
    ...overrides,
  };
}

it("walks a new operator to a first run on approval", async () => {
  const enabled = freshSetup();
  const actions = hubActions({
    refresh: vi.fn(() =>
      Promise.resolve({
        ...enabled,
        providers: {
          ...enabled.providers,
          activeScope: "global",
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
          hasUnreviewedDetected: false,
        },
      } satisfies SetupSnapshot)
    ),
  });
  const onDone = vi.fn();
  const ui = await mount(
    <OnboardingWizardView
      actions={actions}
      initialSnapshot={freshSetup()}
      onClose={vi.fn()}
      onDone={onDone}
    />,
    { height: 60 }
  );
  const frame = await frameWith(ui, "Welcome to Marbles");
  expect(frame, "no provider needed").toContain("no provider needed");
  expect(frame, "provider settings hidden").not.toContain(
    "sk-detectedsecretvalue123"
  );

  await press(ui, "j");
  await press(ui, "y");
  expect(
    await frameWith(ui, "Enabled Codex"),
    "provider enabled on approval"
  ).toContain("Enabled Codex");
  expect(actions.applyDetectedProviders, "global scope").toHaveBeenCalledWith(
    "global"
  );
  expect(actions.refresh, "refreshed after change").toHaveBeenCalled();
  expect(
    await frameWith(ui, "hello"),
    "agent starter offered once a provider is ready"
  ).toContain("Create and run the `hello` agent");

  await press(ui, "y");
  expect(
    actions.scaffoldWorkspace,
    "an approval never moves to another proposal"
  ).not.toHaveBeenCalled();

  await press(ui, "k");
  await press(ui, "y");
  await frameWith(ui, "Working");
  expect(actions.scaffoldWorkspace, "inventory starter").toHaveBeenCalledWith(
    { instructions: "", name: "inventory" },
    "inventory"
  );
  expect(onDone, "hands off the first run").toHaveBeenCalledWith({
    firstRun: "inventory",
  });
});

it("keeps manual setup and a plain start one key away", async () => {
  const onDone = vi.fn();
  const ui = await mount(
    <OnboardingWizardView
      actions={hubActions()}
      initialSnapshot={freshSetup()}
      onClose={vi.fn()}
      onDone={onDone}
    />,
    { height: 60 }
  );
  await frameWith(ui, "Welcome to Marbles");
  await pressEscape(ui);
  expect(onDone, "Esc starts Marbles as it is").toHaveBeenCalledWith({});

  await press(ui, "m");
  expect(await frameWith(ui, "MCP"), "manual setup hub").not.toContain(
    "Welcome to Marbles"
  );
});

it("answers help from the knowledge it is handed", async () => {
  const ui = await mount(
    <WizardOverlay
      context={{ kind: "help", topic: "pools" }}
      knowledge={{
        load: () =>
          Promise.resolve({
            documents: [
              {
                path: "SKILL.md",
                text: "## Pools\nDeclare pools in defineConfig.",
              },
            ],
            origin: "bundled",
          }),
      }}
      onClose={vi.fn()}
    />
  );
  const frame = await frameWith(ui, "Declare pools");
  expect(frame, "docs section").toContain("From the Marbles docs");
  expect(frame, "bundled").toContain("bundled Marbles docs (1 files)");
});
