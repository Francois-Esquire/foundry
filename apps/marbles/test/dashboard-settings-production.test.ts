import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseArgs } from "~/cli/index";
import { theme } from "~/components/ui/theme";
import type {
  RollResult,
  WorkspaceConnection,
  WorkspaceSummary,
} from "~/model/connection";
import type { DashboardSnapshot } from "~/model/dashboard";
import type { SettingsChange } from "~/model/settings";
import type * as Client from "~/process/client";
import { SPAWN_RECORD_ENV } from "~/process/spawned";
import { runInteractive } from "~/tui/interactive";
import { applyTheme } from "~/tui/theme";
import { testHome } from "./helpers/home";

interface Captured {
  attachOptions: Client.AttachOptions[];
  connectCalls: number;
  controller?: AbortController;
  disconnect?: () => void;
  extraWorkspaces: WorkspaceSummary[];
  failSnapshot: boolean;
  failures: unknown[];
  failWorkspaces: boolean;
  readonly handlers: Map<string, Client.SubscriptionHandlers>;
  launch?: (name: string, input: undefined) => Promise<string>;
  noWorkspaces: boolean;
  offline: boolean;
  providerReviews?: boolean[];
  rollResult?: RollResult;
  rollSchedule?: (key: string) => Promise<void>;
  settings?: (changes: SettingsChange) => Promise<void>;
  snapshotCount: number;
  snapshotStatus: string;
  readonly updates: DashboardSnapshot[];
}

const captured = vi.hoisted(
  (): Captured => ({
    attachOptions: [],
    connectCalls: 0,
    extraWorkspaces: [],
    failSnapshot: false,
    failures: [],
    failWorkspaces: false,
    handlers: new Map(),
    noWorkspaces: false,
    offline: false,
    snapshotCount: 0,
    snapshotStatus: "ready",
    updates: [],
  })
);

vi.mock("~/tui/app", () => ({
  openDashboard: (_name: string, controller: AbortController) => {
    captured.controller = controller;
    return Promise.resolve({
      close: () => undefined,
      connect: (host: {
        launch?: (name: string, input: undefined) => Promise<string>;
        settings?: (changes: SettingsChange) => Promise<void>;
        rollSchedule?: (key: string) => Promise<void>;
      }) => {
        captured.launch = host.launch;
        captured.settings = host.settings;
        captured.rollSchedule = host.rollSchedule;
      },
      entry: Promise.resolve(true),
      failure: (error: unknown) => {
        captured.failures.push(error);
        return Promise.resolve();
      },
      onboard: () => Promise.resolve(true),
      onboardWizard: (options: {
        readonly initialSnapshot: {
          readonly providers: { readonly detected: readonly unknown[] };
        };
      }) => {
        captured.providerReviews?.push(
          options.initialSnapshot.providers.detected.length > 0
        );
        return Promise.resolve({ completed: true });
      },
      reviewProviders: async (
        _root: string,
        review: { offered: readonly unknown[] },
        proceed: (accept: boolean) => Promise<void>
      ) => {
        captured.providerReviews?.push(review.offered.length > 0);
        await proceed(false);
        return true;
      },
      update: (snapshot: DashboardSnapshot) => {
        captured.updates.push(snapshot);
      },
    });
  },
}));

vi.mock("~/workspace/host", () => ({ hostWorkspace: vi.fn() }));

vi.mock("~/process/client", async (importOriginal) => {
  const original = await importOriginal<typeof Client>();
  return {
    ...original,
    connect: () => {
      captured.connectCalls += 1;
      if (captured.offline) {
        return Promise.reject(new original.NoProcessError("offline"));
      }
      const summary = (root: string): WorkspaceSummary => ({
        config: null,
        id: "ws",
        root,
        state: "ready",
      });
      let attached: WorkspaceSummary | undefined;
      let isClosed = false;
      const closed = Promise.withResolvers<Client.Disconnect>();
      captured.disconnect = () => {
        isClosed = true;
        closed.resolve({ kind: "stopped" });
      };
      const requireOpen = <T>(work: () => Promise<T>): Promise<T> =>
        isClosed ? Promise.reject(new Error("the connection closed")) : work();
      return Promise.resolve({
        attach: (source: string, options: Client.AttachOptions = {}) => {
          captured.attachOptions.push(options);
          attached = summary(source);
          return Promise.resolve(attached);
        },
        close: () => {
          isClosed = true;
        },
        closed: closed.promise,
        subscribe: (id: string, handlers: Client.SubscriptionHandlers) => {
          captured.handlers.set(id, handlers);
          return () => {
            captured.handlers.delete(id);
          };
        },
        workspace: (target: WorkspaceSummary) =>
          ({
            actions: {
              launch: () => requireOpen(() => Promise.resolve("rn-1")),
            },
            roll: () =>
              requireOpen(() =>
                Promise.resolve(captured.rollResult ?? { lines: [] })
              ),
            snapshot: () => {
              captured.snapshotCount += 1;
              return captured.failSnapshot
                ? Promise.reject(new Error("workspace unreachable"))
                : Promise.resolve({
                    definitions: [
                      {
                        description: "Greet",
                        id: "greet",
                        kind: "step",
                        name: "greet",
                      },
                    ],
                    feed: [],
                    mode: "live",
                    runs: [],
                    status: captured.snapshotStatus,
                    triggers: [],
                    workspace: "ws",
                    workspaceConfig: {
                      configPath: join(target.root, ".foundry", "marbles"),
                      indexPath: null,
                      pools: ["default"],
                      profile: "default",
                      sandbox: "off",
                      sourceKind: "directory" as const,
                      workspaceName: "ws",
                      worktree: "off",
                    },
                    workspaceId: target.id,
                  });
            },
          }) as unknown as WorkspaceConnection,
        workspaces: () =>
          captured.failWorkspaces
            ? Promise.reject(new Error("workspaces unavailable"))
            : Promise.resolve(
                attached && !captured.noWorkspaces
                  ? [attached, ...captured.extraWorkspaces]
                  : []
              ),
      });
    },
  };
});

const DARK_BACKGROUND = "#10141b";
const LIGHT_BACKGROUND = "#f6f9fc";

let dir: string;
let state: string;
let running: Promise<void> | undefined;

async function useHome(providers: boolean) {
  dir = await mkdtemp(join(tmpdir(), "marbles-settings-production-"));
  const home = testHome({ providers });
  vi.stubEnv("FOUNDRY_ROOT", home.path);
  vi.stubEnv(SPAWN_RECORD_ENV, home.env[SPAWN_RECORD_ENV]);
  ({ marblesDir: state } = home.layout);
  captured.updates.length = 0;
  captured.attachOptions = [];
  captured.connectCalls = 0;
  captured.disconnect = undefined;
  captured.handlers.clear();
  captured.launch = undefined;
  captured.offline = false;
  captured.settings = undefined;
  captured.snapshotCount = 0;
  captured.snapshotStatus = "ready";
  captured.controller = undefined;
  captured.providerReviews = [];
  captured.rollSchedule = undefined;
  captured.rollResult = undefined;
  captured.extraWorkspaces = [];
  captured.failSnapshot = false;
  captured.failWorkspaces = false;
  captured.failures = [];
  captured.noWorkspaces = false;
  await mkdir(state, { recursive: true });
}

beforeEach(() => useHome(true));

afterEach(async () => {
  vi.unstubAllEnvs();
  captured.controller?.abort();
  await running;
  running = undefined;
  applyTheme("dark");
  await chmod(state, 0o700).catch(() => undefined);
  await rm(dir, { force: true, recursive: true });
});

async function open() {
  const args = parseArgs([
    "--source",
    join(dir, "workspace", ".foundry", "marbles"),
  ]);
  running = runInteractive(args);
  await vi.waitFor(() => {
    expect(captured.updates.length).toBeGreaterThan(0);
  });
  return captured.settings;
}

function change(
  settings: ((changes: SettingsChange) => Promise<void>) | undefined,
  changes: SettingsChange
): Promise<void> {
  if (!settings) {
    throw new Error("the dashboard connected no settings action");
  }
  let result: Promise<void> | undefined;
  expect(() => {
    result = settings(changes);
  }).not.toThrow();
  if (!result) {
    throw new Error("the settings action returned nothing");
  }
  return result;
}

function shown(): DashboardSnapshot | undefined {
  return captured.updates.at(-1);
}

it("rejects a save over a malformed settings file, changes nothing, and saves once it is repaired", async () => {
  const path = join(state, "settings.json");
  await writeFile(path, "{not json");
  const settings = await open();
  expect(shown()?.settings?.problem).toContain("is not valid JSON");

  await expect(change(settings, { theme: "light" })).rejects.toThrow(
    "fix or remove it to save settings"
  );
  expect(await readFile(path, "utf8")).toBe("{not json");
  expect(theme.colors.background).toBe(DARK_BACKGROUND);

  await writeFile(path, JSON.stringify({ future: 1 }));
  await change(settings, { theme: "light" });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    future: 1,
    theme: "light",
  });
  expect(theme.colors.background).toBe(LIGHT_BACKGROUND);
  const after = shown();
  expect(after?.settings).toMatchObject({ path, theme: "light" });
  expect(after?.settings?.problem).toBeUndefined();
  expect(after?.diagnostics?.map((entry) => entry.message)).toContain(
    "[settings] theme light"
  );
});

it("rejects a save the state root cannot hold, and a later save works", async () => {
  if (process.getuid?.() === 0) {
    return;
  }
  const path = join(state, "settings.json");
  const settings = await open();
  await chmod(state, 0o500);
  await expect(change(settings, { theme: "light" })).rejects.toThrow();
  expect(theme.colors.background).toBe(DARK_BACKGROUND);

  await chmod(state, 0o700);
  await change(settings, { theme: "light" });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ theme: "light" });
  expect(shown()?.settings?.theme).toBe("light");
});

it("continues past provider review without overwriting unreadable settings", async () => {
  await rm(dir, { force: true, recursive: true });
  await useHome(false);
  vi.stubEnv("PATH", "/usr/bin:/bin");
  const path = join(state, "settings.json");
  await writeFile(path, "{not json");

  await open();

  expect(captured.providerReviews).toEqual([false]);
  expect(await readFile(path, "utf8")).toBe("{not json");
  expect(shown()?.settings?.problem).toContain("is not valid JSON");
  expect(shown()?.diagnostics?.map((entry) => entry.message)).toContainEqual(
    expect.stringContaining("could not record provider setup")
  );
});

it("reports a held schedule and accepts a dispatched run with no output", async () => {
  await open();
  const roll = captured.rollSchedule;
  if (!roll) {
    throw new Error("the dashboard connected no schedule action");
  }

  captured.rollResult = {
    lines: ["another log format"],
    skipped: "held by this process",
  };
  await expect(roll("daily")).rejects.toThrow(
    "daily skipped: held by this process"
  );

  captured.rollResult = { lines: ["[schedule] daily → summarize-day"] };
  await expect(roll("daily")).resolves.toBeUndefined();
});

it("stops following a workspace once it leaves the list", async () => {
  await open();
  captured.extraWorkspaces = [
    { config: null, id: "gone", root: join(dir, "gone"), state: "ready" },
  ];
  captured.failSnapshot = true;
  captured.handlers.get("ws")?.generation?.();
  await vi.waitFor(() => {
    expect(captured.handlers.has("gone")).toBe(true);
  });
  captured.extraWorkspaces = [];
  captured.handlers.get("ws")?.generation?.();
  await vi.waitFor(() => {
    expect(captured.handlers.has("gone")).toBe(false);
  });
  expect(captured.handlers.has("ws")).toBe(true);
});

it("shows the workspace stopped and follows nothing once the last one is detached", async () => {
  await open();
  expect(captured.handlers.has("ws")).toBe(true);
  captured.noWorkspaces = true;
  captured.failSnapshot = true;
  captured.handlers.get("ws")?.generation?.();
  await vi.waitFor(() => {
    expect(captured.handlers.size).toBe(0);
  });
  await vi.waitFor(() => {
    expect(shown()?.status).toBe(
      "workspace stopped: no workspace is attached to the Marbles process"
    );
  });
});

it("forwards read-only workspaceConfig and updates machine providers through settings", async () => {
  const settings = await open();
  const initial = shown()?.settings;
  expect(initial?.providers?.map((entry) => entry.id)).toContain("codex");
  expect(initial?.workspaceConfig).toMatchObject({
    indexPath: null,
    pools: ["default"],
    profile: "default",
    sandbox: "off",
    workspaceName: "ws",
    worktree: "off",
  });

  await change(settings, {
    providerAction: { id: "codex", kind: "disable" },
  });
  expect(
    shown()?.settings?.providers?.find((entry) => entry.id === "codex")?.enabled
  ).toBe(false);

  await change(settings, {
    providerAction: { id: "codex", kind: "enable" },
  });
  expect(
    shown()?.settings?.providers?.find((entry) => entry.id === "codex")?.enabled
  ).toBe(true);
});

it("preserves lastSnapshot during reload, refreshes promptly on changed notifications, and passively reconnects offline", async () => {
  const settings = await open();
  const initialCount = captured.snapshotCount;

  captured.handlers.get("ws")?.workspace?.({
    config: null,
    id: "ws",
    root: join(dir, "workspace"),
    state: "reloading",
  });
  expect(shown()?.status).toBe("workspace reloading");
  expect(shown()?.definitions).toHaveLength(1);

  captured.snapshotStatus = "after-change";
  captured.handlers.get("ws")?.workspace?.({
    config: null,
    id: "ws",
    root: join(dir, "workspace"),
    state: "ready",
  });
  captured.handlers.get("ws")?.changed?.();
  await vi.waitFor(
    () => {
      expect(shown()?.status).toBe("after-change");
      expect(captured.snapshotCount).toBeGreaterThan(initialCount);
    },
    { timeout: 500 }
  );

  captured.offline = true;
  captured.disconnect?.();
  await vi.waitFor(() => {
    expect(shown()?.status).toBe("daemon offline — reconnecting...");
  });
  expect(shown()?.definitions).toHaveLength(1);
  await expect(captured.rollSchedule?.("daily")).rejects.toThrow(
    "the connection closed"
  );
  await expect(captured.launch?.("greet", undefined)).rejects.toThrow(
    "the connection closed"
  );
  await change(settings, { theme: "light" });
  expect(shown()?.settings?.theme).toBe("light");
  expect(shown()?.status).toBe("daemon offline — reconnecting...");

  captured.snapshotStatus = "reconnected";
  captured.offline = false;
  await vi.waitFor(
    () => {
      expect(shown()?.status).toBe("reconnected");
      expect(captured.connectCalls).toBeGreaterThanOrEqual(2);
    },
    { timeout: 4000 }
  );
  expect(captured.attachOptions.at(-1)?.setup).toBeUndefined();
  await expect(captured.launch?.("greet", undefined)).resolves.toBe("rn-1");
});

it("keeps the reconnect loop alive when both snapshot and workspaces reject transiently", async () => {
  await open();
  captured.offline = true;
  captured.disconnect?.();
  await vi.waitFor(() => {
    expect(shown()?.status).toBe("daemon offline — reconnecting...");
  });

  captured.failSnapshot = true;
  captured.failWorkspaces = true;
  captured.offline = false;
  await vi.waitFor(
    () => {
      expect(captured.connectCalls).toBeGreaterThanOrEqual(2);
      expect(shown()?.status).toBe("workspace unreachable");
    },
    { timeout: 4000 }
  );
  expect(
    captured.failures,
    "transient refreshList rejection never crashes TUI"
  ).toEqual([]);

  captured.failSnapshot = false;
  captured.failWorkspaces = false;
  captured.snapshotStatus = "recovered-after-transient";
  captured.handlers.get("ws")?.changed?.();
  await vi.waitFor(
    () => {
      expect(shown()?.status).toBe("recovered-after-transient");
    },
    { timeout: 4000 }
  );
  expect(captured.failures).toEqual([]);
});
