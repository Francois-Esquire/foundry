import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordPath } from "@foundry/lib/node/spawn-record";
import { Models } from "@foundry/models";
import { expect, it, vi } from "vitest";
import { Catalog } from "~/authoring/catalog";
import { defineConfig } from "~/authoring/config";
import { initializeDatabase } from "~/database/open";
import { DatabaseProviderStore } from "~/database/providers";
import { guestAuth } from "~/host/guest/credentials";
import { prepareGuest } from "~/host/guest/prepare";
import { stateDatabase } from "~/layout";
import { selectExecutor } from "~/lib/managers/executor";
import { ProviderConfiguration } from "~/lib/providers";
import { claudeCode as claudeCodePlugin } from "~/providers/claude-code";
import { fakeClaude } from "./helpers/claude";
import { testEngine } from "./helpers/engine";
import { homedCli } from "./helpers/homed-cli";
import { pluginOf } from "./helpers/plugins";

it("loads scoped Claude Code catalogs and uses the reported or configured default", async () => {
  const root = mkdtempSync(join(tmpdir(), "claude-list-"));
  const database = await initializeDatabase(stateDatabase(root));
  const store = new DatabaseProviderStore({ database: database.database });
  const models = new Models();
  const machine = join(root, "machine");
  const workspace = join(root, "workspace");
  mkdirSync(machine);
  mkdirSync(workspace);
  const listing = (home: string, rows: unknown) =>
    writeFileSync(join(home, "models.json"), JSON.stringify(rows));
  listing(machine, [
    { value: "opus" },
    { resolvedModel: "claude-sonnet-5", value: "sonnet" },
    { resolvedModel: "claude-opus-5-5", value: "default" },
  ]);
  listing(workspace, [
    { value: "default" },
    { resolvedModel: "claude-sonnet-5", value: "sonnet[1m]" },
  ]);
  const configuration = new ProviderConfiguration({
    environment: { CLAUDE_CONFIG_DIR: machine },
    models,
    plugins: [pluginOf(claudeCodePlugin)],
    store,
    workspace: { dir: root, id: "ws", root },
  });
  vi.stubEnv("ANTHROPIC_API_KEY", "ambient-test-key");
  try {
    const binPath = fakeClaude(root);
    const entry = {
      enabled: true,
      plugin: "claude-code",
      settings: { binPath },
    };
    await store.update("ws", () => ({
      machine: { providers: [{ ...entry, id: "claude-code" }], version: 1 },
      workspace: {
        order: ["claude-code", "work"],
        providers: [
          {
            ...entry,
            defaults: { text: "sonnet[1m]" },
            id: "work",
            settings: {
              binPath: homedCli(binPath, "CLAUDE_CONFIG_DIR", workspace),
            },
          },
        ],
        version: 1,
      },
    }));
    await configuration.read();
    configuration.load();
    expect(models.available("claude-code/opus")).toBe(false);

    expect(await configuration.refresh()).toEqual([]);
    expect(selectExecutor(models).model).toBe("default");
    expect(models.available("claude-code/claude-opus-5-5")).toBe(true);
    expect(models.available("claude-code/sonnet")).toBe(true);
    expect(
      models.resolve("text", "claude-code/sonnet").definition.modelId
    ).toBe("sonnet");
    expect(
      models.resolve("text", "claude-code/claude-sonnet-5").definition.modelId
    ).toBe("claude-sonnet-5");
    expect(models.available("work/sonnet")).toBe(false);
    expect(models.available("claude-code/sonnet[1m]")).toBe(false);
    expect(models.available("work/claude-opus-5-5")).toBe(false);
    expect(models.available("work/claude-sonnet-5")).toBe(true);
    expect(models.resolve("text", { provider: "work" }).model).toBe(
      "sonnet[1m]"
    );

    listing(machine, [{ value: "haiku" }, { value: "opus" }]);
    expect(await configuration.refresh()).toEqual([]);
    expect(selectExecutor(models).model).toBe("haiku");
    expect(models.available("claude-code/default")).toBe(false);
    listing(machine, null);
    expect(await configuration.refresh()).toEqual([
      '"claude-code" kept its last model list; its models could not be listed: Claude Code SDK could not list models',
    ]);
    expect(selectExecutor(models).model).toBe("haiku");
    listing(machine, []);
    expect(await configuration.refresh()).toEqual([]);
    expect(models.available("claude-code/haiku")).toBe(false);
    expect(existsSync(join(machine, "unexpected-request"))).toBe(false);
    expect(existsSync(join(workspace, "unexpected-request"))).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    await configuration.dispose();
    await models.dispose();
    database.close();
    rmSync(root, { force: true, recursive: true });
  }
});

it("records the owned Claude Code listing process and stops it when aborted", async () => {
  const root = mkdtempSync(join(tmpdir(), "claude-abort-"));
  const home = join(root, "account");
  const records = join(root, "processes");
  mkdirSync(home);
  vi.stubEnv("FOUNDRY_ROOT", root);
  writeFileSync(join(home, "models.json"), JSON.stringify("hang"));
  const pidFile = join(home, "listing.pid");
  const controller = new AbortController();
  const reason = new Error("listing cancelled");
  const listing = claudeCodePlugin.list?.({
    env: { CLAUDE_CONFIG_DIR: home },
    settings: { binPath: fakeClaude(root) },
    signal: controller.signal,
  });
  const settled = listing?.catch((error: unknown) => error);
  try {
    await expect
      .poll(
        () => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")) > 0
      )
      .toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const record = recordPath(records, pid);
    expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({
      group: true,
      pid,
    });
    controller.abort(reason);
    expect(await settled).toBe(reason);
    await expect.poll(() => existsSync(record)).toBe(false);
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    controller.abort();
    vi.unstubAllEnvs();
    rmSync(root, { force: true, recursive: true });
  }
});

it("leaves a saved Claude subscription refreshable on the host and refuses an API login", async () => {
  const root = mkdtempSync(join(tmpdir(), "claude-refresh-"));
  const home = join(root, "config");
  mkdirSync(home);
  const file = join(home, ".credentials.json");
  writeFileSync(
    file,
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "expired",
        expiresAt: 1,
        refreshToken: "refreshable",
      },
    })
  );
  const binPath = fakeClaude(root);
  const models = new Models();
  const config = new ProviderConfiguration({
    declared: [
      claudeCodePlugin.configure({ auth: "subscription", binPath, id: "saved" })
        .entry,
    ],
    environment: {
      ANTHROPIC_API_KEY: "ambient-test-key",
      CLAUDE_CONFIG_DIR: home,
      HOME: root,
    },
    models,
    plugins: [claudeCodePlugin],
  });
  const host = testEngine({ models, providers: config, root });
  try {
    expect(await config.refresh()).toEqual([]);
    const ask = async () => {
      const session = await host.agents.session({
        id: "saved-check",
        kind: "agent",
        model: "sonnet",
        prompt: "Hi.",
        provider: "claude-code:saved",
      });
      return await session.generate("hi");
    };
    expect((await ask()).status).toBe("error");
    expect(readFileSync(join(root, "local-accounts"), "utf8").trim()).toBe(
      "undefined"
    );
    rmSync(file);
    await expect(ask()).rejects.toThrow(
      "requires a signed-in Claude subscription"
    );
  } finally {
    await host.dispose();
    rmSync(root, { force: true, recursive: true });
  }
});

it("opens sandbox sessions with the selected Claude account and keeps a resumed session on that account", async () => {
  const root = mkdtempSync(join(tmpdir(), "claude-accounts-"));
  const models = new Models();
  const keyVariable = `TEST_${crypto.randomUUID().replaceAll("-", "").toUpperCase()}`;
  const missingVariable = `${keyVariable}_MISSING`;
  const env = {
    ANTHROPIC_API_KEY: "standard",
    ANTHROPIC_AUTH_TOKEN: "unrelated-bearer",
    ANTHROPIC_BASE_URL: "https://unrelated.invalid",
    CLAUDE_CODE_OAUTH_TOKEN: "subscription-a",
    CLAUDE_CODE_USE_VERTEX: "1",
    HOME: root,
    PATH: root,
    PRIVATE: "unrelated",
    [keyVariable]: "team-secret",
  };
  const team = claudeCodePlugin.configure({
    apiKey: keyVariable,
    default: true,
    id: "team",
  });
  const missing = claudeCodePlugin.configure({
    apiKey: missingVariable,
    id: "missing",
  });
  const configuration = new ProviderConfiguration({
    declared: Catalog.collect({
      config: defineConfig({
        providers: [
          team,
          missing,
          claudeCodePlugin.configure({
            id: "personal",
            oauthToken: "CLAUDE_CODE_OAUTH_TOKEN",
          }),
        ],
      }),
    }).providerEntries,
    environment: env,
    models,
    plugins: [claudeCodePlugin],
    workspace: { dir: root, id: "test", root },
  });
  const launches: Readonly<Record<string, string>>[] = [];
  const host = testEngine({
    models,
    providers: configuration,
    root,
    sandboxGuest: {
      guestAuth,
      prepareGuest: async (box, options) => {
        const guest = await prepareGuest(box, {
          ...options,
          preinstalledExecutable: "/opt/foundry/bin/claude",
        });
        launches.push(guest.environment);
        return guest;
      },
    },
  });
  try {
    fakeClaude(root);
    await configuration.configureMachine(
      claudeCodePlugin.configure({
        auth: "subscription",
        default: true,
        id: "office",
      }).entry
    );
    const problems = await configuration.refresh();
    expect(problems.join(" ")).toContain(missingVariable);
    expect(host.harnesses).toEqual(["claude-code"]);
    expect(models.available({ provider: "missing" })).toBe(false);
    expect(models.resolve("text", "claude-code/sonnet").provider).toBe("team");
    expect(models.resolve("text", { provider: "office" }).provider).toBe(
      "office"
    );
    expect(
      claudeCodePlugin.settings.safeParse({
        apiKey: keyVariable,
        auth: "subscription",
      }).success
    ).toBe(false);
    const local = async (provider: string) => {
      const session = await host.agents.session({
        id: `local-${provider.replaceAll(":", "-")}`,
        kind: "agent",
        model: "sonnet",
        prompt: "Test.",
        provider,
      });
      expect((await session.generate("test")).status).toBe("error");
    };
    await local("claude-code:office");
    await local("claude-code:team");
    expect(
      readFileSync(join(root, "local-accounts"), "utf8")
        .trim()
        .split("\n")
        .slice(-2)
    ).toEqual(["subscription-a", "team-secret"]);
    const sandbox = await host.sandboxes.start({});
    const agent = {
      id: "writer",
      kind: "agent" as const,
      model: "sonnet",
      prompt: "Read the workspace.",
      provider: "claude-code",
    };
    await expect(
      host.agents.session(
        { ...agent, provider: "claude-code:missing" },
        { sandbox }
      )
    ).rejects.toThrow(missingVariable);
    expect(launches).toHaveLength(0);
    const preferred = await host.agents.session(agent, { sandbox });
    expect(preferred.ref.provider).toBe("team");
    expect(configuration.instance("team")?.usage?.billing).toBe("metered");
    const named = await host.agents.session(
      { ...agent, provider: "claude-code:office" },
      { sandbox }
    );
    expect(named.ref.provider).toBe("office");
    const resumed = await host.agents.session(agent, {
      sandbox,
      session: preferred.ref,
    });
    expect(resumed.ref).toEqual(preferred.ref);
    await host.agents.session(agent, { oauthToken: "once", sandbox });
    expect(
      launches.map(
        (environment) =>
          environment.ANTHROPIC_API_KEY ?? environment.CLAUDE_CODE_OAUTH_TOKEN
      )
    ).toEqual(["team-secret", "subscription-a", "team-secret", "once"]);
    for (const environment of launches) {
      expect(environment).not.toHaveProperty(keyVariable);
      expect(environment).not.toHaveProperty("PRIVATE");
      expect(environment).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
      expect(environment).not.toHaveProperty("ANTHROPIC_BASE_URL");
      expect(environment).not.toHaveProperty("CLAUDE_CODE_USE_VERTEX");
    }
    expect(JSON.stringify(configuration.list())).not.toContain("team-secret");
    await configuration.configureMachine(
      claudeCodePlugin.configure({
        auth: "subscription",
        default: true,
        id: "claude-code",
      }).entry
    );
    await configuration.setOrder(["office", "personal"]);
    expect(models.resolve("text", { provider: "claude-code" }).provider).toBe(
      "office"
    );
    await configuration.setOrder(["claude-code", "office"]);
    const original = await host.agents.session(agent, { sandbox });
    expect(original.ref.provider).toBe("claude-code");
    await configuration.setOrder(undefined);
    expect(models.resolve("text", { provider: "claude-code" }).provider).toBe(
      "team"
    );
    expect(
      models.resolve("text", "claude-code:claude-code/sonnet").provider
    ).toBe("claude-code");
    expect(models.available("codex:office/sonnet")).toBe(false);
    const explicit = {
      id: "writer",
      kind: "agent" as const,
      model: "claude-code:office/sonnet",
      prompt: agent.prompt,
    };
    expect(
      (await host.agents.session(explicit, { sandbox })).ref.provider
    ).toBe("office");
    expect(
      (await host.agents.session(explicit, { sandbox, session: named.ref })).ref
    ).toEqual(named.ref);
    await expect(
      host.agents.session(explicit, { sandbox, session: preferred.ref })
    ).rejects.toMatchObject({ code: "SESSION_ROUTE_CONFLICT" });
    expect(
      (await host.agents.session(agent, { sandbox, session: original.ref })).ref
    ).toEqual(original.ref);
  } finally {
    await host.dispose();
    rmSync(root, { force: true, recursive: true });
  }
});
