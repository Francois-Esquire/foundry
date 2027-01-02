import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliIo } from "~/cli/context";
import { parseArgs, runCli } from "~/cli/index";
import { providerStoreAt } from "~/storage/providers";
import {
  discoverProviderSetup,
  inspectProviders,
} from "~/workspace/provider-setup";
import { fakeClaude } from "./helpers/claude";
import { fakeCodex } from "./helpers/codex";

function captureIo(): {
  readonly io: CliIo;
  readonly stderr: () => string;
  readonly stdout: () => string;
} {
  let out = "";
  let err = "";
  return {
    io: {
      diagnose(line) {
        err += `${line}\n`;
      },
      print(line) {
        out += `${line}\n`;
      },
      stderr(text) {
        err += text;
      },
      stdout(text) {
        out += text;
      },
    },
    stderr: () => err,
    stdout: () => out,
  };
}

describe("marbles providers CLI", () => {
  const previousExitCode = process.exitCode;
  let root: string;
  let bin: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "marbles-providers-cli-"));
    bin = mkdtempSync(join(tmpdir(), "marbles-providers-bin-"));
    vi.stubEnv("FOUNDRY_ROOT", root);
    vi.stubEnv("CURSOR_API_KEY", "");
    vi.stubEnv("GROK_BUILD_API_KEY", "");
    process.exitCode = 0;
  });

  afterEach(() => {
    process.exitCode = previousExitCode ?? 0;
    vi.unstubAllEnvs();
    rmSync(root, { force: true, recursive: true });
    rmSync(bin, { force: true, recursive: true });
  });

  async function run(
    argv: readonly string[],
    options: { readonly interactive?: boolean } = {}
  ) {
    process.exitCode = 0;
    const captured = captureIo();
    await runCli(argv, undefined, {
      interactive: options.interactive ?? false,
      io: captured.io,
    });
    return {
      exitCode: process.exitCode ?? 0,
      stderr: captured.stderr(),
      stdout: captured.stdout(),
    };
  }

  it("inspects, sets up headlessly, and toggles providers end to end", async () => {
    fakeClaude(bin);
    fakeCodex(bin);
    vi.stubEnv("PATH", bin);

    const initialText = await run(["providers"]);
    expect(initialText.exitCode, "initial list text exit").toBe(0);
    expect(initialText.stdout, "initial list text").toContain("(none)");
    expect(initialText.stdout, "initial list detected").toContain(
      "Detected (not configured):"
    );
    expect(initialText.stdout, "initial list hint").toContain(
      "marbles providers setup --yes"
    );
    expect(initialText.stdout, "initial list unavailable").toContain(
      "pi not on PATH"
    );

    const initialJson = await run(["providers", "list", "--json"]);
    expect(initialJson.exitCode, "initial list json exit").toBe(0);
    expect(JSON.parse(initialJson.stdout), "initial list json").toEqual({
      configured: [],
      detected: [
        {
          id: "claude-code",
          label: "Claude Code",
          plugin: "claude-code",
          scope: "machine",
        },
        {
          id: "codex",
          label: "Codex",
          plugin: "codex",
          scope: "machine",
        },
      ],
      unavailable: [
        {
          id: "pi",
          label: "Pi",
          reason: "pi not on PATH",
        },
        {
          id: "antigravity",
          label: "Antigravity",
          reason: "agy not on PATH",
        },
        {
          id: "hermes",
          label: "Hermes",
          reason: "hermes-acp or Hermes Agent CLI not on PATH",
        },
        {
          id: "cursor",
          label: "Grok Build",
          reason: "CURSOR_API_KEY not set and no Grok Build login found",
        },
        {
          id: "opencode",
          label: "OpenCode",
          reason: "opencode CLI not on PATH",
        },
      ],
    });

    const refusedNonInteractive = await run(["providers", "setup"], {
      interactive: false,
    });
    expect(refusedNonInteractive.exitCode, "non-interactive refusal exit").toBe(
      1
    );
    expect(refusedNonInteractive.stderr, "non-interactive refusal").toContain(
      "--yes"
    );

    const refusedJson = await run(["providers", "setup", "--json"], {
      interactive: true,
    });
    expect(refusedJson.exitCode, "json without --yes refusal exit").toBe(1);
    expect(refusedJson.stderr, "json without --yes refusal").toContain("--yes");

    const setupJson = await run(["providers", "setup", "--yes", "--json"]);
    expect(setupJson.exitCode, "setup --yes --json exit").toBe(0);
    expect(JSON.parse(setupJson.stdout), "setup --yes --json").toEqual({
      configured: true,
      conflict: false,
      message: "Saved for every workspace on this machine.",
      offered: [
        { id: "claude-code", label: "Claude Code" },
        { id: "codex", label: "Codex" },
      ],
      reserved: [],
      saved: ["claude-code", "codex"],
    });

    const rerun = await run(["providers", "setup", "-y"]);
    expect(rerun.exitCode, "rerun setup -y exit").toBe(0);
    expect(rerun.stdout, "rerun setup -y").toContain("already configured");

    const disabled = await run(["providers", "disable", "codex"]);
    expect(disabled.exitCode, "disable codex exit").toBe(0);
    expect(disabled.stdout.trim(), "disable codex text").toBe(
      "disabled codex (machine)"
    );

    const afterDisable = await run(["providers", "--json"]);
    expect(afterDisable.exitCode, "list after disable exit").toBe(0);
    expect(JSON.parse(afterDisable.stdout), "list after disable").toEqual({
      configured: [
        {
          enabled: true,
          id: "claude-code",
          label: "Claude Code",
          plugin: "claude-code",
          sandboxSignedIn: false,
          scope: "machine",
        },
        {
          enabled: false,
          id: "codex",
          label: "Codex",
          plugin: "codex",
          scope: "machine",
        },
      ],
      detected: [],
      unavailable: [
        {
          id: "pi",
          label: "Pi",
          reason: "pi not on PATH",
        },
        {
          id: "antigravity",
          label: "Antigravity",
          reason: "agy not on PATH",
        },
        {
          id: "hermes",
          label: "Hermes",
          reason: "hermes-acp or Hermes Agent CLI not on PATH",
        },
        {
          id: "cursor",
          label: "Grok Build",
          reason: "CURSOR_API_KEY not set and no Grok Build login found",
        },
        {
          id: "opencode",
          label: "OpenCode",
          reason: "opencode CLI not on PATH",
        },
      ],
    });

    const enabled = await run(["providers", "enable", "codex", "--json"]);
    expect(enabled.exitCode, "enable codex exit").toBe(0);
    expect(JSON.parse(enabled.stdout), "enable codex json").toEqual({
      enabled: true,
      id: "codex",
      plugin: "codex",
      scope: "machine",
    });

    const missing = await run(["providers", "enable", "pi"]);
    expect(missing.exitCode, "enable unconfigured exit").toBe(1);
    expect(missing.stderr, "enable unconfigured error").toContain(
      'provider "pi" is not configured'
    );
    expect(missing.stderr, "enable unconfigured hint").toContain(
      "marbles providers setup --yes"
    );

    const piBin = join(bin, "pi");
    writeFileSync(piBin, "#!/bin/sh\n");
    chmodSync(piBin, 0o755);
    const addedPi = await run(["providers", "setup", "-y", "--json"]);
    expect(addedPi.exitCode, "incremental setup -y exit").toBe(0);
    expect(JSON.parse(addedPi.stdout), "incremental setup -y").toMatchObject({
      configured: true,
      conflict: false,
      saved: ["pi"],
    });
  }, 15_000);

  it("reports workspace-reserved providers and empty detection cleanly", async () => {
    vi.stubEnv("PATH", bin);
    const emptySetup = await run(["providers", "setup", "--yes", "--json"]);
    expect(emptySetup.exitCode, "empty setup exit").toBe(0);
    expect(JSON.parse(emptySetup.stdout), "empty setup json").toMatchObject({
      configured: false,
      conflict: false,
      offered: [],
      reserved: [],
      saved: [],
    });

    const state = join(root, "marbles");
    await providerStoreAt(state).update("ws-1", () => ({
      workspace: {
        providers: [
          { enabled: true, id: "claude-code", plugin: "claude-code" },
        ],
        version: 1,
      },
    }));
    fakeClaude(bin);
    fakeCodex(bin);

    const listed = await run(["providers", "--json"]);
    expect(listed.exitCode, "reserved list exit").toBe(0);
    expect(JSON.parse(listed.stdout), "reserved list json").toMatchObject({
      configured: [
        {
          enabled: true,
          id: "claude-code",
          plugin: "claude-code",
          scope: "workspace",
          workspace: "ws-1",
        },
      ],
      detected: [
        {
          id: "claude-code",
          plugin: "claude-code",
          scope: "machine",
          taken: "ws-1",
        },
        {
          id: "codex",
          plugin: "codex",
          scope: "machine",
        },
      ],
    });

    const setupReserved = await run(["providers", "setup", "--yes", "--json"]);
    expect(setupReserved.exitCode, "reserved setup exit").toBe(0);
    expect(
      JSON.parse(setupReserved.stdout),
      "reserved setup json"
    ).toMatchObject({
      configured: true,
      conflict: false,
      reserved: [{ id: "claude-code", taken: "ws-1" }],
      saved: ["codex"],
    });
  }, 15_000);

  it("handles concurrent setup races and custom/workspace-configured plugins accurately", async () => {
    const state = join(root, "marbles");
    const store = providerStoreAt(state);

    await store.update("ws-only", () => ({
      machine: {
        providers: [
          { enabled: true, id: "claude-work", plugin: "claude-code" },
        ],
        version: 1,
      },
      workspace: {
        providers: [{ enabled: true, id: "codex", plugin: "codex" }],
        version: 1,
      },
    }));
    vi.stubEnv("PATH", bin);
    const report = await inspectProviders({ marblesDir: state });
    expect(
      report.unavailable.map((entry) => entry.id),
      "configured plugins (custom id + workspace scope) excluded from unavailable"
    ).toEqual(["pi", "antigravity", "hermes", "cursor", "opencode"]);

    const raceRoot = mkdtempSync(join(tmpdir(), "marbles-providers-race-"));
    try {
      const raceState = join(raceRoot, "marbles");
      fakeClaude(bin);
      fakeCodex(bin);
      const discovered = await discoverProviderSetup({
        marblesDir: raceState,
        recheck: true,
      });
      expect(discovered.configured, "before concurrent init").toBe(false);
      await providerStoreAt(raceState).update(undefined, () => ({
        machine: {
          providers: [{ enabled: true, id: "codex", plugin: "codex" }],
          version: 1,
        },
      }));
      const raced = await discovered.save();
      expect(raced, "after concurrent init").toMatchObject({
        configured: true,
        conflict: false,
        saved: [],
      });

      vi.stubEnv("FOUNDRY_ROOT", raceRoot);
      const providerSetupModule = await import("~/workspace/provider-setup");
      const originalDiscover = discoverProviderSetup;
      const discoverSpy = vi
        .spyOn(providerSetupModule, "discoverProviderSetup")
        .mockImplementationOnce(async (options) => {
          const setup = await originalDiscover(options);
          return {
            ...setup,
            async save() {
              await providerStoreAt(raceState).update("ws-racer", () => ({
                workspace: {
                  providers: [
                    {
                      enabled: true,
                      id: "claude-code",
                      plugin: "claude-code",
                    },
                  ],
                  version: 1,
                },
              }));
              return setup.save();
            },
          };
        });
      try {
        const conflicted = await run(["providers", "setup", "--yes", "--json"]);
        expect(conflicted.exitCode, "setup conflict exit code").toBe(1);
        expect(
          JSON.parse(conflicted.stdout),
          "setup conflict json payload"
        ).toMatchObject({
          configured: true,
          conflict: true,
          saved: [],
        });
      } finally {
        discoverSpy.mockRestore();
      }
    } finally {
      rmSync(raceRoot, { force: true, recursive: true });
    }
  }, 15_000);

  it("validates providers subcommand arguments and flags", () => {
    expect(parseArgs(["providers"])).toMatchObject({
      action: "list",
      command: "providers",
    });
    expect(parseArgs(["providers", "list"])).toMatchObject({
      action: "list",
      command: "providers",
    });
    expect(parseArgs(["providers", "setup", "--yes"])).toMatchObject({
      action: "setup",
      command: "providers",
      yes: true,
    });
    expect(parseArgs(["providers", "setup", "-y"])).toMatchObject({
      action: "setup",
      command: "providers",
      yes: true,
    });
    expect(parseArgs(["providers", "enable", "codex"])).toMatchObject({
      action: "enable",
      command: "providers",
      id: "codex",
    });
    expect(parseArgs(["providers", "disable", "codex"])).toMatchObject({
      action: "disable",
      command: "providers",
      id: "codex",
    });

    expect(() => parseArgs(["providers", "bogus"])).toThrow(
      "providers takes list, setup [--yes], enable <id>, disable <id>, login [claude-code], or logout [claude-code]"
    );
    expect(() => parseArgs(["providers", "list", "--yes"])).toThrow(
      "--yes is only valid with setup"
    );
    expect(() => parseArgs(["providers", "enable"])).toThrow(
      "providers enable takes one provider id"
    );
    expect(() => parseArgs(["providers", "disable", "a", "b"])).toThrow(
      "providers disable takes one provider id"
    );
    expect(() => parseArgs(["providers", "setup", "extra"])).toThrow(
      "providers setup takes no positional arguments"
    );
    expect(() => parseArgs(["providers", "-x"])).toThrow("unknown option -x");
    expect(() => parseArgs(["providers", "--source", "-y", "setup"])).toThrow(
      "--source takes a value, not the flag -y"
    );
    expect(() => parseArgs(["list", "-y"])).toThrow("list: unknown option -y");
  });
});
