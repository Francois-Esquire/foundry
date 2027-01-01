import type { SetupSnapshot } from "~/setup/types";

export function freshSetup(): SetupSnapshot {
  return {
    marblesDir: "/state",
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
      claudeSandboxSignedIn: false,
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

export function codexEnabled(setup: SetupSnapshot): SetupSnapshot {
  return {
    ...setup,
    providers: {
      ...setup.providers,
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
  };
}
