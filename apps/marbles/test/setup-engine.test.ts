import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provider } from "@foundry/models";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  inspectSetup,
  recordProviderSetupDismissed,
  runNonInteractiveSetup,
} from "~/setup/index";
import {
  installMcpTarget,
  MARBLES_MCP_SERVER,
  McpConfigError,
  removeMcpTarget,
} from "~/setup/mcp";
import { needsAutoSetup } from "~/setup/needs";
import {
  applyDetectedProviders,
  configureSetupProvider,
  removeSetupProvider,
  toggleSetupProvider,
} from "~/setup/providers";
import { installMarblesSkill } from "~/setup/skills";
import { scaffoldWorkspace } from "~/setup/workspace";
import { workspaceAt } from "~/storage/workspace";
import { pluginOf } from "./helpers/plugins";

const makePlugin = (id: string, found: boolean) =>
  pluginOf({
    catalog: () => [],
    create: ({ id: name }) => ({
      provider: {
        available: true,
        id: name,
        languageModel: () => ({}) as never,
        models: [],
      } satisfies Provider,
    }),
    detect: () => (found ? {} : null),
    id,
    label: id.toUpperCase(),
    settings: z.object({ apiKey: z.string().optional() }),
  });

const PLUGINS = [
  makePlugin("claude-code", true),
  makePlugin("codex", true),
  makePlugin("pi", false),
];

let root: string;
let homeDir: string;
let state: string;
let workspaceDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "marbles-setup-engine-"));
  homeDir = join(root, "home");
  state = join(root, "state");
  workspaceDir = join(root, "repo");
  await mkdir(homeDir, { recursive: true });
  await mkdir(state, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
});

afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

describe("shared setup engine", () => {
  it("sweeps providers (global & local), workspace scaffolding, MCP (local & global), and skills end to end", async () => {
    const inspect = () =>
      inspectSetup({
        config: "./.foundry/marbles",
        directory: workspaceDir,
        env: { HOME: homeDir, PATH: "/usr/bin:/bin" },
        homeDir,
        marblesDir: state,
        plugins: PLUGINS,
      });

    // 1. Fresh state: needs auto-setup
    const initial = await inspect();
    expect(initial.providers.hasActiveProvider, "initial providers").toBe(
      false
    );
    expect(initial.providers.activeScope, "initial activeScope").toBe("none");
    expect(
      initial.providers.detected.map((entry) => entry.id),
      "initial detected"
    ).toEqual(["claude-code", "codex"]);
    expect(
      initial.providers.unavailable.map((entry) => entry.id),
      "initial unavailable"
    ).toEqual(["pi"]);
    expect(initial.workspace.hasSource, "initial workspace").toBe(false);
    expect(initial.mcp.local.installed, "initial local mcp").toBe(false);
    expect(initial.skills.installed, "initial skills").toBe(false);
    expect(needsAutoSetup(initial), "needsAutoSetup fresh").toBe(true);

    // 2. Providers: add global, toggle off/on, add local instance, configure, remove
    const ws = workspaceAt(
      state,
      initial.workspace.workspaceId,
      initial.workspace.root
    );
    const addedGlobal = await applyDetectedProviders({
      ids: ["claude-code"],
      marblesDir: state,
      plugins: PLUGINS,
      scope: "global",
      workspace: ws,
    });
    expect(addedGlobal.added, "added global provider").toEqual(["claude-code"]);

    const afterGlobal = await inspect();
    expect(afterGlobal.providers.hasActiveProvider, "global active").toBe(true);
    expect(afterGlobal.providers.activeScope, "global activeScope").toBe(
      "global"
    );
    expect(
      needsAutoSetup(afterGlobal),
      "still needs setup because workspace has no source"
    ).toBe(true);

    const toggledOff = await toggleSetupProvider({
      enabled: false,
      id: "claude-code",
      marblesDir: state,
      plugins: PLUGINS,
      scope: "global",
      workspace: ws,
    });
    expect(toggledOff.enabled, "toggled off").toBe(false);
    expect((await inspect()).providers.hasActiveProvider).toBe(false);

    await toggleSetupProvider({
      enabled: true,
      id: "claude-code",
      marblesDir: state,
      plugins: PLUGINS,
      scope: "global",
      workspace: ws,
    });

    const addedLocal = await toggleSetupProvider({
      enabled: true,
      id: "codex",
      marblesDir: state,
      plugins: PLUGINS,
      scope: "local",
      workspace: ws,
    });
    expect(addedLocal.scope, "added local provider").toBe("local");

    const configuredLocal = await configureSetupProvider({
      marblesDir: state,
      plugins: PLUGINS,
      record: {
        default: true,
        enabled: true,
        id: "codex",
        plugin: "codex",
        settings: { apiKey: "OPENAI_API_KEY" },
      },
      scope: "local",
      workspace: ws,
    });
    expect(configuredLocal.scope).toBe("local");

    const afterLocal = await inspect();
    expect(
      afterLocal.providers.activeScope,
      "local overrides activeScope"
    ).toBe("local");
    expect(afterLocal.providers.local.map((p) => p.id)).toEqual(["codex"]);
    expect(afterLocal.providers.global.map((p) => p.id)).toEqual([
      "claude-code",
    ]);

    await removeSetupProvider({
      id: "codex",
      marblesDir: state,
      plugins: PLUGINS,
      workspace: ws,
    });
    expect(
      (await inspect()).providers.activeScope,
      "falls back to global"
    ).toBe("global");

    // 3. Workspace scaffolding: creates files and never overwrites
    const scaffolded = await scaffoldWorkspace({
      configPath: initial.workspace.configPath,
      skipIfExists: true,
    });
    expect(scaffolded.created, "scaffolded workspace").toBe(true);
    const secondScaffold = await scaffoldWorkspace({
      configPath: initial.workspace.configPath,
      skipIfExists: true,
    });
    expect(secondScaffold.created, "idempotent scaffold").toBe(false);

    const afterWorkspace = await inspect();
    expect(afterWorkspace.workspace.hasSource, "workspace has source").toBe(
      true
    );
    expect(afterWorkspace.workspace.hasIndex, "workspace has index").toBe(true);
    expect(
      needsAutoSetup(afterWorkspace),
      "configured workspace + global provider fallback skips auto-setup"
    ).toBe(false);

    // 4. Local .mcp.json: preserves existing servers/keys, idempotent, safe remove
    const mcpPath = join(workspaceDir, ".mcp.json");
    await writeFile(
      mcpPath,
      JSON.stringify(
        {
          customKey: true,
          mcpServers: {
            other: { args: ["serve"], command: "other-mcp" },
          },
        },
        null,
        2
      )
    );
    const installedLocalMcp = installMcpTarget({
      homeDir,
      root: workspaceDir,
      targetId: "local",
    });
    expect(installedLocalMcp.action, "installed local mcp").toBe("installed");
    expect(JSON.parse(await readFile(mcpPath, "utf8"))).toEqual({
      customKey: true,
      mcpServers: {
        marbles: MARBLES_MCP_SERVER,
        other: { args: ["serve"], command: "other-mcp" },
      },
    });
    expect(
      installMcpTarget({
        homeDir,
        root: workspaceDir,
        targetId: "local",
      }).action,
      "idempotent local mcp"
    ).toBe("unchanged");
    expect((await inspect()).mcp.local.installed).toBe(true);

    const removedLocalMcp = removeMcpTarget({
      homeDir,
      root: workspaceDir,
      targetId: "local",
    });
    expect(removedLocalMcp.action, "removed local mcp").toBe("removed");
    expect(JSON.parse(await readFile(mcpPath, "utf8"))).toEqual({
      customKey: true,
      mcpServers: {
        other: { args: ["serve"], command: "other-mcp" },
      },
    });

    // 5. Global MCP targets: Claude Code JSON, Cursor JSON, Codex TOML
    await writeFile(
      join(homeDir, ".claude.json"),
      JSON.stringify({ theme: "dark" })
    );
    await mkdir(join(homeDir, ".cursor"), { recursive: true });
    await mkdir(join(homeDir, ".codex"), { recursive: true });
    await writeFile(
      join(homeDir, ".codex", "config.toml"),
      'model = "o3"\n\n[mcp_servers.other]\ncommand = "other"\n'
    );

    const detectedMcp = await inspect();
    expect(
      detectedMcp.mcp.global
        .filter((t) => t.detected)
        .map((t) => t.id)
        .sort()
    ).toEqual(["claude-code", "codex", "cursor"]);

    expect(
      installMcpTarget({ homeDir, root: workspaceDir, targetId: "claude-code" })
        .action
    ).toBe("installed");
    expect(
      installMcpTarget({ homeDir, root: workspaceDir, targetId: "cursor" })
        .action
    ).toBe("installed");
    expect(
      installMcpTarget({ homeDir, root: workspaceDir, targetId: "codex" })
        .action
    ).toBe("installed");
    expect(
      installMcpTarget({ homeDir, root: workspaceDir, targetId: "codex" })
        .action,
      "codex TOML idempotent"
    ).toBe("unchanged");

    const codexToml = await readFile(
      join(homeDir, ".codex", "config.toml"),
      "utf8"
    );
    expect(codexToml).toContain('model = "o3"');
    expect(codexToml).toContain("[mcp_servers.other]");
    expect(codexToml).toContain("[mcp_servers.marbles]");
    expect(codexToml).toContain('command = "marbles"');
    expect(codexToml).toContain('args = ["mcp"]');

    expect(
      removeMcpTarget({ homeDir, root: workspaceDir, targetId: "codex" }).action
    ).toBe("removed");
    const codexAfterRemove = await readFile(
      join(homeDir, ".codex", "config.toml"),
      "utf8"
    );
    expect(codexAfterRemove).toContain("[mcp_servers.other]");
    expect(codexAfterRemove).not.toContain("[mcp_servers.marbles]");

    const localSkill = await installMarblesSkill({
      root: workspaceDir,
      scope: "local",
      targets: ["agents"],
    });
    expect(localSkill.installed, localSkill.message).toBe(true);
    expect(localSkill.args).toEqual([
      "skill",
      "install",
      "--local",
      "--target",
      "agents",
    ]);
    const globalSkill = await installMarblesSkill({
      homeDir,
      scope: "global",
      targets: ["claude"],
    });
    expect(globalSkill.installed, globalSkill.message).toBe(true);
    expect(globalSkill.stdout).toBe(
      `${join(homeDir, ".claude", "skills", "marbles")}\n`
    );
    const afterSkills = await inspect();
    expect(afterSkills.skills.local.installed).toBe(true);
    expect(afterSkills.skills.global.installed).toBe(true);
    expect(afterSkills.skills.installed).toBe(true);
  });

  it("refuses to overwrite malformed .mcp.json and handles non-interactive defaults cleanly", async () => {
    const mcpPath = join(workspaceDir, ".mcp.json");
    await writeFile(mcpPath, "{ broken json");
    expect(() =>
      installMcpTarget({ homeDir, root: workspaceDir, targetId: "local" })
    ).toThrow(McpConfigError);
    expect(await readFile(mcpPath, "utf8")).toBe("{ broken json");
    await rm(mcpPath);

    const result = await runNonInteractiveSetup({
      config: "./.foundry/marbles",
      directory: workspaceDir,
      env: { HOME: homeDir, PATH: "/usr/bin:/bin" },
      homeDir,
      marblesDir: state,
      plugins: PLUGINS,
    });
    expect(result.providers.added).toEqual(["claude-code", "codex"]);
    expect(result.workspace.created).toBe(true);
    expect(result.mcp?.action).toBe("installed");
    expect(needsAutoSetup(result.snapshot)).toBe(false);
  });

  it("handles Codex TOML [[array-of-tables]], .env subtables, quoted/inline entries, and multiline strings safely", async () => {
    const codexDir = join(homeDir, ".codex");
    const codexPath = join(codexDir, "config.toml");
    await mkdir(codexDir, { recursive: true });

    // 1. Complex TOML with multiline string containing fake header + [[skills.config]] + [mcp_servers.marbles.env] + preceding comment
    const complexToml = [
      'prompt = """',
      "line 1",
      "",
      "",
      "[mcp_servers.marbles]",
      '"""',
      "",
      '[mcp_servers."marbles"]',
      'command = "marbles"',
      'args = ["mcp"]',
      "",
      "[mcp_servers.marbles.env]",
      'FOO = "bar"',
      "",
      "# Keep this comment for skills",
      "[[skills.config]]",
      'name = "demo"',
      "",
    ].join("\n");
    await writeFile(codexPath, complexToml);

    // Already detected via quoted header -> install is unchanged (no duplicate!)
    expect(
      installMcpTarget({ homeDir, root: workspaceDir, targetId: "codex" })
        .action
    ).toBe("unchanged");
    expect(await readFile(codexPath, "utf8")).toBe(complexToml);

    // Removal strips both [mcp_servers."marbles"] and [mcp_servers.marbles.env],
    // preserves [[skills.config]], its leading comment, and the blank lines inside the multiline string.
    expect(
      removeMcpTarget({ homeDir, root: workspaceDir, targetId: "codex" }).action
    ).toBe("removed");
    const afterRemove = await readFile(codexPath, "utf8");
    expect(afterRemove).toContain(
      'prompt = """\nline 1\n\n\n[mcp_servers.marbles]\n"""'
    );
    expect(afterRemove).not.toContain('[mcp_servers."marbles"]');
    expect(afterRemove).not.toContain("[mcp_servers.marbles.env]");
    expect(afterRemove).not.toContain('FOO = "bar"');
    expect(afterRemove).toContain(
      '# Keep this comment for skills\n[[skills.config]]\nname = "demo"'
    );

    // 2. Inline [mcp_servers]\nmarbles = { ... } is detected and never duplicated
    const inlineToml =
      '[mcp_servers]\nmarbles = { command = "custom-marbles", args = ["mcp"] }\n';
    await writeFile(codexPath, inlineToml);
    expect(
      installMcpTarget({ homeDir, root: workspaceDir, targetId: "codex" })
        .action
    ).toBe("unchanged");
    expect(await readFile(codexPath, "utf8")).toBe(inlineToml);
    expect(
      removeMcpTarget({ homeDir, root: workspaceDir, targetId: "codex" }).action
    ).toBe("removed");
    expect(await readFile(codexPath, "utf8")).not.toContain("custom-marbles");
  });

  it("preserves symlinks, file modes (0600 for new global configs), and custom JSON MCP entries", async () => {
    // 1. New global config created with 0o600
    await mkdir(join(homeDir, ".cursor"), { recursive: true });
    const cursorPath = join(homeDir, ".cursor", "mcp.json");
    expect(
      installMcpTarget({ homeDir, root: workspaceDir, targetId: "cursor" })
        .action
    ).toBe("installed");
    if (process.platform !== "win32") {
      expect((await stat(cursorPath)).mode % 0o1000).toBe(0o600);
    }

    // 2. Symlinked .claude.json stays a symlink and updates its target in place
    const realClaude = join(root, "dotfiles-claude.json");
    await writeFile(realClaude, JSON.stringify({ existing: true }), {
      mode: 0o600,
    });
    const claudeLink = join(homeDir, ".claude.json");
    await symlink(realClaude, claudeLink);
    expect(
      installMcpTarget({ homeDir, root: workspaceDir, targetId: "claude-code" })
        .action
    ).toBe("installed");
    expect((await lstat(claudeLink)).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(realClaude, "utf8"))).toMatchObject({
      existing: true,
      mcpServers: { marbles: MARBLES_MCP_SERVER },
    });

    // 3. Custom JSON MCP entry is preserved without overwriting
    const customLocal = join(workspaceDir, ".mcp.json");
    const customPayload = {
      mcpServers: {
        marbles: { args: ["mcp", "--custom"], command: "/custom/marbles" },
      },
    };
    await writeFile(customLocal, JSON.stringify(customPayload, null, 2));
    expect(
      installMcpTarget({ homeDir, root: workspaceDir, targetId: "local" })
        .action
    ).toBe("unchanged");
    expect(JSON.parse(await readFile(customLocal, "utf8"))).toEqual(
      customPayload
    );
  });

  it("toggles requested scope when provider exists in both scopes, establishes custom --source identity before local persist, and propagates skill abort", async () => {
    // 1. Custom --source ./automation scaffolds first so local providers persist under the final workspaceId
    const customResult = await runNonInteractiveSetup({
      config: "./automation",
      directory: workspaceDir,
      env: { HOME: homeDir, PATH: "/usr/bin:/bin" },
      homeDir,
      marblesDir: state,
      plugins: PLUGINS,
      scope: "local",
    });
    expect(customResult.workspace.created).toBe(true);
    expect(customResult.providers.added).toEqual(["claude-code", "codex"]);
    expect(customResult.snapshot.providers.local.map((p) => p.id)).toEqual([
      "claude-code",
      "codex",
    ]);

    // 2. Dual-scope toggle edits only the requested scope
    const ws = workspaceAt(
      state,
      customResult.snapshot.workspace.workspaceId,
      customResult.snapshot.workspace.root
    );
    await toggleSetupProvider({
      enabled: false,
      id: "codex",
      marblesDir: state,
      plugins: PLUGINS,
      scope: "local",
      workspace: ws,
    });
    await toggleSetupProvider({
      enabled: true,
      id: "codex",
      marblesDir: state,
      plugins: PLUGINS,
      scope: "global",
      workspace: ws,
    });
    // Now codex exists in both global (enabled) and local (disabled). Disabling global must only touch global.
    await toggleSetupProvider({
      enabled: false,
      id: "codex",
      marblesDir: state,
      plugins: PLUGINS,
      scope: "global",
      workspace: ws,
    });
    const afterDual = await inspectSetup({
      config: "./automation",
      directory: workspaceDir,
      env: { HOME: homeDir, PATH: "/usr/bin:/bin" },
      homeDir,
      marblesDir: state,
      plugins: PLUGINS,
    });
    expect(
      afterDual.providers.global.find((p) => p.id === "codex")?.enabled
    ).toBe(false);
    expect(
      afterDual.providers.local.find((p) => p.id === "codex")?.enabled
    ).toBe(false);

    // 3. Explicit --global non-interactive setup does not write local .mcp.json or workspace files
    const freshRepo = join(root, "global-only-repo");
    await mkdir(freshRepo, { recursive: true });
    const globalOnly = await runNonInteractiveSetup({
      config: "./.foundry/marbles",
      directory: freshRepo,
      env: { HOME: homeDir, PATH: "/usr/bin:/bin" },
      homeDir,
      marblesDir: state,
      plugins: PLUGINS,
      scope: "global",
    });
    expect(globalOnly.workspace.created).toBe(false);
    expect(globalOnly.mcp).toBeUndefined();
    expect(globalOnly.snapshot.mcp.local.installed).toBe(false);

    // 4. Deleted-source needsAutoSetup returns true when recordedConfig !== null and hasSource === false
    expect(
      needsAutoSetup({
        ...afterDual,
        workspace: {
          ...afterDual.workspace,
          hasSource: false,
          recorded: true,
          recordedConfig: "/repo/.foundry/marbles",
        },
      }),
      "deleted source triggers auto-setup"
    ).toBe(true);

    const controller = new AbortController();
    controller.abort();
    const aborted = await installMarblesSkill({
      root: workspaceDir,
      scope: "local",
      signal: controller.signal,
    });
    expect(aborted.installed).toBe(false);
    expect(aborted.message).toContain("aborted");

    const unbundled = await installMarblesSkill({
      packageRoot: workspaceDir,
      root: workspaceDir,
      scope: "local",
    });
    expect(unbundled.installed).toBe(false);
    expect(unbundled.message).toContain("has no bundled docs or skill");

    // 7. Local .mcp.json symlink cannot write outside workspace
    const outsideTarget = join(root, "outside-host.json");
    await writeFile(
      outsideTarget,
      `${JSON.stringify({ keep: true })}\n`,
      "utf8"
    );
    const symlinkWorkspace = join(root, "symlink-workspace");
    await mkdir(symlinkWorkspace, { recursive: true });
    await symlink(outsideTarget, join(symlinkWorkspace, ".mcp.json"));
    expect(() =>
      installMcpTarget({
        homeDir,
        root: symlinkWorkspace,
        targetId: "workspace",
      })
    ).toThrow(McpConfigError);
    expect(JSON.parse(await readFile(outsideTarget, "utf8"))).toEqual({
      keep: true,
    });

    // 8. Codex TOML inline mcp_servers table is refused without corruption,
    // and multiline strings with '[' in dotted Marbles assignments don't delete later sections
    const codexDir = join(homeDir, ".codex");
    await mkdir(codexDir, { recursive: true });
    const codexPath = join(codexDir, "config.toml");
    const inlineTable = 'mcp_servers = { other = { command = "other" } }\n';
    await writeFile(codexPath, inlineTable, "utf8");
    expect(() =>
      installMcpTarget({
        homeDir,
        root: workspaceDir,
        targetId: "codex",
      })
    ).toThrow(McpConfigError);
    expect(await readFile(codexPath, "utf8")).toBe(inlineTable);

    const dottedMultiline = [
      'mcp_servers.marbles.env.BANNER = """',
      "hello [unclosed bracket",
      '"""',
      "",
      "[profiles.keep]",
      'model = "o3"',
      "",
    ].join("\n");
    await writeFile(codexPath, dottedMultiline, "utf8");
    const removedDotted = removeMcpTarget({
      homeDir,
      root: workspaceDir,
      targetId: "codex",
    });
    expect(removedDotted.action).toBe("removed");
    expect(await readFile(codexPath, "utf8")).toContain("[profiles.keep]");
  });

  it("respects dismissed provider setup when no providers are available", async () => {
    const noPlugins = [makePlugin("pi", false)];
    await scaffoldWorkspace({
      configPath: join(workspaceDir, ".foundry", "marbles"),
    });
    const before = await inspectSetup({
      config: "./.foundry/marbles",
      directory: workspaceDir,
      homeDir,
      marblesDir: state,
      plugins: noPlugins,
    });
    expect(needsAutoSetup(before), "first launch needs setup").toBe(true);

    recordProviderSetupDismissed(state, []);
    const after = await inspectSetup({
      config: "./.foundry/marbles",
      directory: workspaceDir,
      homeDir,
      marblesDir: state,
      plugins: noPlugins,
    });
    expect(needsAutoSetup(after), "after dismiss skips auto-setup").toBe(false);
  });
});
