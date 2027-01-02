import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "bun";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parseArgs } from "~/cli/index";
import {
  DEFAULT_SETTINGS,
  isUsageAccessAllowed,
  isUsageAccessEnabled,
  loadSettings,
  saveSettings,
} from "~/cli/settings";
import { theme } from "~/components/ui/theme";
import { THEME_NAMES } from "~/model/settings";
import { settingsPath } from "~/paths";
import { providerStoreAt } from "~/storage/providers";
import { applyTheme, settingsView, terminalTheme } from "~/tui/theme";
import { fakeClaude } from "./helpers/claude";

let state: string;

beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), "marbles-settings-"));
});

afterEach(async () => {
  applyTheme("dark");
  await rm(state, { force: true, recursive: true });
});

function withFoundryRoot(value: string | undefined, body: () => void): void {
  const previous = process.env.FOUNDRY_ROOT;
  if (value === undefined) {
    delete process.env.FOUNDRY_ROOT;
  } else {
    process.env.FOUNDRY_ROOT = value;
  }
  try {
    body();
  } finally {
    if (previous === undefined) {
      delete process.env.FOUNDRY_ROOT;
    } else {
      process.env.FOUNDRY_ROOT = previous;
    }
  }
}

it("lives at the state root: ~/.foundry/marbles by default", () => {
  withFoundryRoot(undefined, () => {
    expect(settingsPath(parseArgs([]).marblesDir)).toBe(
      join(homedir(), ".foundry", "marbles", "settings.json")
    );
  });
});

it("follows FOUNDRY_ROOT", () => {
  const home = join(state, "home");
  withFoundryRoot(home, () => {
    expect(settingsPath(parseArgs([]).marblesDir)).toBe(
      join(home, "marbles", "settings.json")
    );
  });
});

it("uses defaults without a file, and round-trips a saved theme", async () => {
  const path = settingsPath(state);
  expect(loadSettings(path)).toEqual({ path, settings: DEFAULT_SETTINGS });
  expect(saveSettings(path, { theme: "light" })).toEqual({ theme: "light" });
  expect(loadSettings(path)).toEqual({ path, settings: { theme: "light" } });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ theme: "light" });
});

it("keeps keys it does not know when it saves", async () => {
  const path = settingsPath(state);
  await writeFile(path, JSON.stringify({ future: { a: 1 }, theme: "dark" }));
  saveSettings(path, { theme: "light" });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    future: { a: 1 },
    theme: "light",
  });
});

it("falls back to the default theme for a value it does not know, and says why", async () => {
  const path = settingsPath(state);
  await writeFile(path, JSON.stringify({ theme: "nonexistent" }));
  const loaded = loadSettings(path);
  expect(loaded.settings).toEqual(DEFAULT_SETTINGS);
  expect(loaded.problem).toContain('theme "nonexistent"');
});

it("lists all bundled themes and prints and saves settings from the CLI", () => {
  const cli = (...args: string[]) =>
    spawnSync([process.execPath, "src/cli.ts", "settings", ...args], {
      env: { ...process.env, FOUNDRY_ROOT: state },
    });
  const listed = cli("themes");
  expect(listed.exitCode).toBe(0);
  expect(listed.stdout.toString().trim().split("\n")).toEqual(THEME_NAMES);
  expect(THEME_NAMES).toHaveLength(44);
  expect(cli("get", "theme").stdout.toString().trim()).toBe("dark");
  expect(cli().stdout.toString().trim()).toBe("theme: dark");
  expect(cli("set", "theme", "opencode").exitCode).toBe(0);
  expect(cli("get", "theme").stdout.toString().trim()).toBe("opencode");
  expect(JSON.parse(cli("--json").stdout.toString())).toEqual({
    theme: "opencode",
  });
  expect(JSON.parse(cli("get", "theme", "--json").stdout.toString())).toEqual({
    key: "theme",
    value: "opencode",
  });
  const unknown = cli("set", "theme", "no-such-theme");
  expect(unknown.exitCode).toBe(1);
  expect(unknown.stderr.toString()).toContain(
    'unknown theme "no-such-theme"; marbles settings themes lists them'
  );
  expect(
    loadSettings(settingsPath(join(state, "marbles"))).settings.theme
  ).toBe("opencode");
}, 15_000);

it("saves machine settings by variable name and switches the default independently for each plugin", async () => {
  fakeClaude(state);
  const env = {
    ANTHROPIC_API_KEY: "fixture-secret",
    FOUNDRY_ROOT: state,
    HOME: state,
    PATH: state,
  };
  const configure = (plugin: string, ...args: string[]) =>
    spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "src/cli.ts",
        "settings",
        plugin,
        ...args,
      ],
      { env }
    );
  const work = configure(
    "claude-code",
    "work",
    "ANTHROPIC_API_KEY",
    "--default"
  );
  expect(work.stderr.toString()).not.toContain(env.ANTHROPIC_API_KEY);
  expect(work.exitCode, work.stderr.toString()).toBe(0);
  expect(configure("claude-code", "personal", "--default").exitCode).toBe(0);
  expect(
    configure(
      "codex",
      "engineering",
      '{"apiKey":"OPENAI_API_KEY"}',
      "--default"
    ).exitCode
  ).toBe(0);
  expect(configure("pi", "usage", "ANTHROPIC_API_KEY").exitCode).toBe(0);
  expect(configure("codex", "engineering", "--no-default").exitCode).toBe(0);
  expect(configure("claude-code", "work", "{}").exitCode).toBe(0);
  expect(configure("typo", "unknown").exitCode).toBe(1);
  const saved = (await providerStoreAt(join(state, "marbles")).read()).machine;
  expect(saved?.providers).toEqual([
    {
      enabled: true,
      id: "work",
      plugin: "claude-code",
      settings: {},
    },
    {
      default: true,
      enabled: true,
      id: "personal",
      plugin: "claude-code",
      settings: {},
    },
    {
      default: false,
      enabled: true,
      id: "engineering",
      plugin: "codex",
      settings: { apiKey: "OPENAI_API_KEY" },
    },
    {
      enabled: true,
      id: "usage",
      plugin: "pi",
      settings: { apiKey: "ANTHROPIC_API_KEY" },
    },
  ]);
  expect(configure("claude-code", "work", env.ANTHROPIC_API_KEY).exitCode).toBe(
    1
  );
}, 15_000);

it("ignores an unreadable file, and refuses to overwrite it", async () => {
  const path = settingsPath(state);
  for (const content of ["{not json", "[1, 2]"]) {
    await writeFile(path, content);
    const loaded = loadSettings(path);
    expect(loaded.settings).toEqual(DEFAULT_SETTINGS);
    expect(loaded.problem).toContain("using defaults");
    expect(() => saveSettings(path, { theme: "light" })).toThrow(
      "fix or remove it"
    );
    expect(await readFile(path, "utf8")).toBe(content);
  }
});

it("applies Control Room across the terminal and preserves the classic palettes", () => {
  expect(theme.colors.background).toBe("#10141b");
  expect(theme.colors.warning).toBe("#ffca68");
  applyTheme("light");
  expect(theme.colors.background).toBe("#f6f9fc");
  applyTheme("classic-light");
  expect(theme.colors.background).toBe("#fbf1c7");
  applyTheme("classic-dark");
  expect(theme.colors.background).toBe("#282828");
  expect(theme.colors.warning).toBe("#fabd2f");
  applyTheme("dark");
  expect(theme.colors.background).toBe("#10141b");
});

it("lists every theme with its label and swatches for the settings panel", () => {
  const view = settingsView({ path: "settings.json", theme: "light" });
  expect(view).toMatchObject({
    label: "Light",
    path: "settings.json",
    theme: "light",
  });
  expect(view.themes.map(({ name }) => name)).toEqual(THEME_NAMES);
  const { colors } = terminalTheme("light");
  expect(view.themes[1]).toEqual({
    label: "Light",
    name: "light",
    swatches: {
      accent: colors.accent,
      background: colors.background,
      primary: colors.primary,
    },
  });
});

it("reads, validates, and toggles usageAccess via settings and CLI", async () => {
  const path = settingsPath(state);
  expect(isUsageAccessAllowed(loadSettings(path))).toBe(true);
  expect(isUsageAccessEnabled(loadSettings(path).settings)).toBe(true);
  expect(saveSettings(path, { usageAccess: false })).toEqual({
    theme: "dark",
    usageAccess: false,
  });
  expect(isUsageAccessAllowed(loadSettings(path))).toBe(false);

  await writeFile(
    path,
    JSON.stringify({ theme: "dark", usageAccess: "false" })
  );
  const invalid = loadSettings(path);
  expect(invalid.settings).toEqual(DEFAULT_SETTINGS);
  expect(invalid.problem).toContain('usageAccess "false"');
  expect(isUsageAccessAllowed(invalid)).toBe(false);

  await writeFile(path, "{not valid json");
  expect(isUsageAccessAllowed(loadSettings(path))).toBe(false);

  const cli = (...args: string[]) =>
    spawnSync([process.execPath, "src/cli.ts", "settings", ...args], {
      env: { ...process.env, FOUNDRY_ROOT: state },
    });
  const cliPath = settingsPath(join(state, "marbles"));
  expect(cli("get", "usageAccess").stdout.toString().trim()).toBe("true");
  expect(cli("set", "usageAccess", "off").exitCode).toBe(0);
  expect(cli("get", "usageAccess").stdout.toString().trim()).toBe("false");
  expect(
    JSON.parse(cli("get", "usageAccess", "--json").stdout.toString())
  ).toEqual({
    key: "usageAccess",
    value: false,
  });
  expect(cli().stdout.toString().trim()).toBe(
    "theme: dark\nusageAccess: false"
  );
  await writeFile(cliPath, "{not valid json");
  expect(cli("get", "usageAccess").stdout.toString().trim()).toBe("false");
  expect(cli().stdout.toString().trim()).toBe(
    "theme: dark\nusageAccess: false"
  );
  await writeFile(cliPath, JSON.stringify({ theme: "dark" }));
  expect(cli("set", "usageAccess", "on").exitCode).toBe(0);
  expect(cli("get", "usageAccess").stdout.toString().trim()).toBe("true");
  const bad = cli("set", "usageAccess", "maybe");
  expect(bad.exitCode).toBe(1);
  expect(bad.stderr.toString()).toContain("expected true or false");
}, 60_000);
