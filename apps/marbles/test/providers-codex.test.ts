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
import { Models } from "@foundry/models";
import { expect, it, vi } from "vitest";
import { initializeDatabase } from "~/database/open";
import { DatabaseProviderStore } from "~/database/providers";
import { guestAuth } from "~/host/guest/credentials";
import { stateDatabase } from "~/layout";
import { selectExecutor } from "~/lib/managers/executor";
import { ProviderConfiguration } from "~/lib/providers";
import { codex as codexPlugin } from "~/providers/codex";
import { fakeCodex } from "./helpers/codex";
import { homedCli } from "./helpers/homed-cli";
import { pluginOf } from "./helpers/plugins";

it("loads the configured Codex accounts independently and honors model defaults", async () => {
  const root = mkdtempSync(join(tmpdir(), "codex-list-"));
  const db = await initializeDatabase(stateDatabase(root));
  const store = new DatabaseProviderStore({ database: db.database });
  const binPath = fakeCodex(root);
  const machineHome = join(root, "machine");
  const workspaceHome = join(root, "workspace");
  mkdirSync(machineHome);
  mkdirSync(workspaceHome);
  writeFileSync(
    join(machineHome, "config.toml"),
    [
      'model_provider = "local"',
      'approval_policy = "on-request"',
      "[model_providers.local]",
      'name = "Local"',
      'base_url = "http://localhost:8080/v1"',
      'env_key = "CODEX_API_KEY"',
      "[model_providers.other]",
      'experimental_bearer_token = "private-value"',
    ].join("\n")
  );
  writeFileSync(join(machineHome, "auth.json"), '{"fixture":"saved-login"}');
  const listing = (home: string, rows: unknown) =>
    writeFileSync(join(home, "models.json"), JSON.stringify(rows));
  listing(machineHome, null);
  listing(workspaceHome, [
    { id: "workspace-preferred" },
    { id: "workspace-default", isDefault: true },
  ]);
  const provider = { enabled: true, plugin: "codex", settings: { binPath } };
  await store.update("ws", () => ({
    machine: { providers: [{ ...provider, id: "codex" }], version: 1 },
    workspace: {
      order: ["codex", "work"],
      providers: [
        {
          ...provider,
          defaults: { text: "workspace-preferred" },
          id: "work",
          settings: {
            apiKey: "CODEX_API_KEY",
            binPath: homedCli(binPath, "TEST_CATALOG_DIR", workspaceHome),
          },
        },
      ],
      version: 1,
    },
  }));
  const models = new Models();
  const config = new ProviderConfiguration({
    environment: {
      CODEX_API_KEY: "team-key",
      CODEX_HOME: machineHome,
      OPENAI_API_KEY: "personal-key",
      OPENAI_BASE_URL: "http://localhost:8081/env/v1",
      PATH: "",
      TEST_CATALOG_DIR: machineHome,
    },
    models,
    plugins: [pluginOf(codexPlugin)],
    store,
    workspace: { dir: workspaceHome, id: "ws", root },
  });
  try {
    await expect(
      codexPlugin.list?.({
        env: { CODEX_HOME: machineHome, OPENAI_API_KEY: "personal-key" },
        settings: { binPath },
        signal: new AbortController().signal,
      })
    ).rejects.toThrow("The selected Codex route requires CODEX_API_KEY.");
    expect(models.available("codex/machine-default")).toBe(false);
    expect(await config.refresh()).toEqual([
      '"codex" has no models; its models could not be listed: Codex app-server could not list models',
    ]);
    expect(models.available("codex/gpt-5.5")).toBe(false);
    listing(machineHome, [
      { id: "gpt-5.5" },
      { id: "gpt-6.2-sol" },
      { id: "machine-default", isDefault: true },
    ]);
    expect(await config.refresh()).toEqual([]);
    expect(selectExecutor(models).model).toBe("machine-default");
    expect(models.available("codex/sol")).toBe(true);
    const autoEnv = config.executionOf("codex")?.env;
    const namedEnv = config.executionOf("work")?.env;
    await expect(guestAuth("codex", { env: autoEnv })).rejects.toThrow(
      "custom endpoint"
    );
    await expect(
      guestAuth("codex", { apiKey: "override", env: autoEnv })
    ).rejects.toThrow("custom endpoint");
    expect(await guestAuth("codex", { env: namedEnv })).toEqual({
      apiKey: "team-key",
      kind: "apiKey",
    });
    expect(readFileSync(join(machineHome, "listing-login"), "utf8")).toBe(
      "personal-key"
    );
    expect(readFileSync(join(workspaceHome, "listing-login"), "utf8")).toBe(
      "team-key"
    );
    const active = readFileSync(join(machineHome, "active-config"), "utf8");
    expect(active).toContain('model_provider = "local"');
    expect(active).toContain('base_url = "http://localhost:8080/v1"');
    expect(active).toContain('approval_policy = "on-request"');
    expect(active).not.toContain("private-value");
    expect(active).not.toContain("team-key");
    expect(active).not.toContain("personal-key");
    expect(
      readFileSync(join(workspaceHome, "active-config"), "utf8")
    ).not.toContain("localhost");
    writeFileSync(
      join(machineHome, "config.toml"),
      'openai_base_url = "http://localhost:8080/v1"'
    );
    await config.refresh();
    expect(readFileSync(join(machineHome, "active-config"), "utf8")).toContain(
      'openai_base_url = "http://localhost:8080/v1"'
    );
    expect(
      readFileSync(join(workspaceHome, "active-config"), "utf8")
    ).not.toContain("localhost");
    await expect(guestAuth("codex", { env: autoEnv })).rejects.toThrow(
      "custom endpoint"
    );
    expect(await guestAuth("codex", { env: namedEnv })).toMatchObject({
      apiKey: "team-key",
    });
    writeFileSync(join(machineHome, "config.toml"), 'openai_base_url = ""');
    await config.refresh();
    expect(readFileSync(join(machineHome, "active-config"), "utf8")).toContain(
      'openai_base_url = "http://localhost:8081/env/v1"'
    );
    expect(
      readFileSync(join(workspaceHome, "active-config"), "utf8")
    ).not.toContain("openai_base_url");
    await expect(guestAuth("codex", { env: autoEnv })).rejects.toThrow(
      "custom endpoint"
    );
    writeFileSync(
      join(machineHome, "config.toml"),
      'openai_base_url = "invalid-url"'
    );
    await expect(guestAuth("codex", { env: autoEnv })).rejects.toThrow(
      "Invalid openai_base_url"
    );
    using keyed = models.resolve("text", "codex:work/workspace-default");
    await expect(
      keyed.open().doGenerate({
        prompt: [{ content: [{ text: "test", type: "text" }], role: "user" }],
      })
    ).rejects.toThrow();
    expect(readFileSync(join(workspaceHome, "turn-login"), "utf8")).toBe(
      "team-key"
    );
    const subscriptionSettings = { binPath, codexHome: workspaceHome };
    const subscriptionEnv = {
      CODEX_HOME: machineHome,
      OPENAI_API_KEY: "unrelated",
    };
    const listSubscription = () =>
      codexPlugin.list?.({
        env: subscriptionEnv,
        settings: subscriptionSettings,
        signal: new AbortController().signal,
      });
    await expect(listSubscription()).rejects.toThrow("could not list models");
    writeFileSync(join(workspaceHome, "subscription"), "");
    writeFileSync(
      join(workspaceHome, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: "subscription-b", account_id: "b" },
      })
    );
    expect(await listSubscription()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "workspace-default" }),
      ])
    );
    const subscription = codexPlugin.create({
      env: subscriptionEnv,
      id: "subscription",
      models: [],
      scope: "workspace",
      settings: subscriptionSettings,
    });
    expect(
      await guestAuth("codex", { env: subscription.execution?.env })
    ).toMatchObject({
      kind: "chatgpt",
      tokens: { accessToken: "subscription-b", chatgptAccountId: "b" },
    });
    using held = models.resolve("text", "codex/sol");
    expect(held.open().modelId).toBe("gpt-6.2-sol");
    listing(machineHome, [
      { id: "gpt-6.10-sol" },
      { id: "gpt-6.2-sol" },
      { id: "machine-default", isDefault: true },
    ]);
    expect(await config.refresh()).toEqual([]);
    using newer = models.resolve("text", "codex/sol");
    expect(newer.open().modelId).toBe("gpt-6.10-sol");
    expect(held.open().modelId).toBe("gpt-6.2-sol");
    expect(selectExecutor(models).model).toBe("machine-default");
    expect(models.resolve("text", { provider: "work" }).model).toBe(
      "workspace-preferred"
    );
    expect(models.available("codex/workspace-default")).toBe(false);
    expect(models.available("work/workspace-default")).toBe(true);
    expect(models.available("work/machine-default")).toBe(false);

    listing(machineHome, null);
    expect(await config.refresh()).toEqual([
      '"codex" kept its last model list; its models could not be listed: Codex app-server could not list models',
    ]);
    expect(models.available("codex/machine-default")).toBe(true);

    listing(machineHome, []);
    expect(await config.refresh()).toEqual([]);
    expect(models.available("codex/machine-default")).toBe(false);
    expect(models.available("codex/sol")).toBe(false);
    expect(models.available("codex/gpt-5.5")).toBe(false);
    expect(config.list().find(({ id }) => id === "codex")?.state).toBe(
      "unavailable"
    );

    listing(workspaceHome, [{ id: "workspace-default", isDefault: true }]);
    expect(await config.refresh()).toEqual([]);
    expect(config.list().find(({ id }) => id === "work")).toMatchObject({
      problem:
        'the default text model "workspace-preferred" is not in the catalog',
      state: "unloadable",
    });
    expect(models.available("work/workspace-default")).toBe(false);
  } finally {
    await config.dispose();
    await models.dispose();
    db.close();
    rmSync(root, { force: true, recursive: true });
  }
});

it("uses the configured PATH for discovery when Codex is absent", async () => {
  const root = mkdtempSync(join(tmpdir(), "codex-absent-"));
  fakeCodex(root);
  vi.stubEnv("PATH", root);
  try {
    const env = {};
    expect(codexPlugin.detect?.({ env })).toBeNull();
    const models = await codexPlugin.list?.({
      env,
      settings: {},
      signal: new AbortController().signal,
    });
    expect(models).toEqual([]);
    expect(
      codexPlugin.create({
        env,
        id: "codex",
        models: [],
        scope: "machine",
        settings: {},
      }).provider.available
    ).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { force: true, recursive: true });
  }
});

it("stops the discovery app-server when an in-flight list is aborted", async () => {
  const root = mkdtempSync(join(tmpdir(), "codex-abort-"));
  const home = join(root, "account");
  mkdirSync(home);
  writeFileSync(join(home, "models.json"), JSON.stringify("hang"));
  const pidFile = join(home, "listing.pid");
  const controller = new AbortController();
  const reason = new Error("listing cancelled");
  const listing = codexPlugin.list?.({
    env: { CODEX_HOME: home },
    settings: { binPath: fakeCodex(root) },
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
    controller.abort(reason);
    expect(await settled).toBe(reason);
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            return false;
          }
          throw error;
        }
      })
      .toBe(false);
  } finally {
    controller.abort();
    rmSync(root, { force: true, recursive: true });
  }
});
