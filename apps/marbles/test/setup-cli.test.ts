import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliIo } from "~/cli/context";
import { formatHelp, runCli } from "~/cli/index";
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

let root: string;
let foundryRoot: string;
let workspaceDir: string;
let binDir: string;
let previousCwd: string;
let previousExitCode: typeof process.exitCode;

beforeEach(async () => {
  previousCwd = process.cwd();
  previousExitCode = process.exitCode;
  root = await mkdtemp(join(tmpdir(), "marbles-setup-cli-"));
  foundryRoot = join(root, "foundry");
  workspaceDir = join(root, "workspace");
  binDir = join(root, "bin");
  await mkdir(foundryRoot, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  fakeCodex(binDir);
  vi.stubEnv("FOUNDRY_ROOT", foundryRoot);
  vi.stubEnv("HOME", root);
  vi.stubEnv("PATH", `${binDir}:/usr/bin:/bin`);
  process.chdir(workspaceDir);
});

afterEach(async () => {
  process.chdir(previousCwd);
  process.exitCode = previousExitCode;
  vi.unstubAllEnvs();
  await rm(root, { force: true, recursive: true });
});

describe("marbles setup CLI", () => {
  it("exposes setup in Core help and redirects moved init command to marbles setup", async () => {
    const help = formatHelp();
    expect(help).toContain("marbles setup");
    expect(help).toContain("Core:\n  marbles");
    expect(help).toContain("setup --status");
    expect(help).toContain("setup --yes");

    const initAttempt = captureIo();
    await runCli(["init"], undefined, {
      interactive: false,
      io: initAttempt.io,
    });
    expect(process.exitCode).toBe(1);
    expect(initAttempt.stderr()).toContain("init is now marbles setup");
  });

  it("supports --status, --json, --no-tui, --yes, and targeted sub-actions idempotently", async () => {
    // 1. --status --json before setup
    const statusJson = captureIo();
    await runCli(["setup", "--status", "--json"], undefined, {
      interactive: false,
      io: statusJson.io,
    });
    expect(statusJson.stderr()).toBe("");
    const before = JSON.parse(statusJson.stdout());
    expect(before.needsAutoSetup, "needsAutoSetup before").toBe(true);
    expect(before.workspace.hasSource).toBe(false);
    expect(before.mcp.local.installed).toBe(false);

    // 2. --no-tui prints readable status
    const statusText = captureIo();
    await runCli(["setup", "--no-tui"], undefined, {
      interactive: true,
      io: statusText.io,
    });
    expect(statusText.stdout()).toContain("Marbles Setup Status");
    expect(statusText.stdout()).toContain("1. Providers:");
    expect(statusText.stdout()).toContain("2. Workspace:");
    expect(statusText.stdout()).toContain("3. MCP Server:");
    expect(statusText.stdout()).toContain("4. Skills:");

    // 3. setup --yes applies defaults (global provider, workspace starter, local .mcp.json)
    const applyYes = captureIo();
    await runCli(["setup", "--yes", "--json"], undefined, {
      interactive: false,
      io: applyYes.io,
    });
    const applied = JSON.parse(applyYes.stdout());
    expect(applied.providers.added).toContain("codex");
    expect(applied.workspace.created).toBe(true);
    expect(applied.mcp.action).toBe("installed");
    expect(
      existsSync(join(workspaceDir, ".foundry", "marbles", "hello.ts"))
    ).toBe(true);
    expect(existsSync(join(workspaceDir, ".mcp.json"))).toBe(true);

    // 4. Re-running setup --yes is idempotent
    const reapply = captureIo();
    await runCli(["setup", "--yes", "--json"], undefined, {
      interactive: false,
      io: reapply.io,
    });
    const reapplied = JSON.parse(reapply.stdout());
    expect(reapplied.providers.added).toEqual([]);
    expect(reapplied.workspace.created).toBe(false);
    expect(reapplied.mcp.action).toBe("unchanged");

    // 5. Targeted sub-actions: workspace custom step, mcp remove/re-add, mcp global target
    const customStep = captureIo();
    await runCli(
      [
        "setup",
        "workspace",
        "--name",
        "triage",
        "--instructions",
        "Keep it short",
      ],
      undefined,
      { interactive: false, io: customStep.io }
    );
    expect(customStep.stdout()).toContain('Created starter step "triage"');
    const triageSource = await readFile(
      join(workspaceDir, ".foundry", "marbles", "triage.ts"),
      "utf8"
    );
    expect(triageSource).toContain("Keep it short");

    const inventory = captureIo();
    await runCli(["setup", "workspace", "--starter", "inventory"], undefined, {
      interactive: false,
      io: inventory.io,
    });
    expect(inventory.stdout()).toContain('Created starter step "inventory"');
    expect(
      await readFile(
        join(workspaceDir, ".foundry", "marbles", "inventory.ts"),
        "utf8"
      )
    ).toContain('readdir(run.cwd ?? ".")');

    for (const [args, refusal] of [
      [["--starter", "inventory", "--name", "x"], "fixed name"],
      [["--starter", "cloud"], "agent or inventory"],
    ] as const) {
      const refused = captureIo();
      await runCli(["setup", "workspace", ...args], undefined, {
        interactive: false,
        io: refused.io,
      });
      expect(process.exitCode).toBe(1);
      expect(refused.stderr()).toContain(refusal);
      process.exitCode = previousExitCode;
    }

    const removeMcp = captureIo();
    await runCli(["setup", "mcp", "--local", "--remove", "--json"], undefined, {
      interactive: false,
      io: removeMcp.io,
    });
    expect(JSON.parse(removeMcp.stdout()).action).toBe("removed");

    const addCodexMcp = captureIo();
    await runCli(["setup", "mcp", "--target", "codex", "--json"], undefined, {
      interactive: false,
      io: addCodexMcp.io,
    });
    expect(JSON.parse(addCodexMcp.stdout()).action).toBe("installed");
    expect(
      await readFile(join(root, ".codex", "config.toml"), "utf8")
    ).toContain("[mcp_servers.marbles]");

    // 6. setup skills requires --yes when non-interactive
    const skillsRefused = captureIo();
    await runCli(["setup", "skills"], undefined, {
      interactive: false,
      io: skillsRefused.io,
    });
    expect(process.exitCode).toBe(1);
    expect(skillsRefused.stderr()).toContain("setup skills requires --yes");
    process.exitCode = previousExitCode;

    // 7. Invalid flag combinations (including read-only --status with --yes)
    const statusYes = captureIo();
    await runCli(["setup", "--status", "--yes"], undefined, {
      interactive: false,
      io: statusYes.io,
    });
    expect(process.exitCode).toBe(1);
    expect(statusYes.stderr()).toContain("--status is read-only");
    process.exitCode = previousExitCode;

    const conflictScope = captureIo();
    await runCli(["setup", "--global", "--local"], undefined, {
      interactive: false,
      io: conflictScope.io,
    });
    expect(process.exitCode).toBe(1);
    expect(conflictScope.stderr()).toContain(
      "choose either --global or --local"
    );
  });

  it("surfaces zero-provider warning and worktree hint on marbles start without altering --json", async () => {
    const { startCommand } = await import("~/cli/commands/start");
    const { createCliContext } = await import("~/cli/context");
    const { layout } = await import("~/paths");
    const { DEFAULT_SOURCE } = await import("~/workspace/source");

    const mainDir = join(root, "main-checkout");
    const worktreeDir = join(root, "wt-checkout");
    await mkdir(join(worktreeDir, ".foundry", "marbles"), { recursive: true });
    await mkdir(mainDir, { recursive: true });

    const runStart = async (options: {
      readonly directory: string;
      readonly json: boolean;
      readonly root: string;
      readonly sourceExplicit?: boolean;
    }) => {
      const captured = captureIo();
      const { artifacts, marblesDir, workspacesDir } = layout();
      const ctx = createCliContext({
        argv: ["start"],
        flags: {
          artifacts,
          config: DEFAULT_SOURCE,
          directory: options.directory,
          json: options.json,
          marblesDir,
          workspacesDir,
          ...(options.sourceExplicit ? { sourceExplicit: true } : {}),
        },
        interactive: false,
        io: captured.io,
      });
      const hosted = {
        client: { hello: { pid: 4242 } },
        id: "ws-main",
        kind: "remote" as const,
        workspace: {
          config: join(options.root, ".foundry", "marbles"),
          root: options.root,
        },
      };
      await startCommand.run(
        {
          ...ctx,
          attachWorkspace: async (fn) => await fn(hosted as never),
        },
        { noTriggers: false }
      );
      return captured;
    };

    // Unconfigured providers + implicit worktree canonicalizing to main checkout
    const human = await runStart({
      directory: worktreeDir,
      json: false,
      root: mainDir,
    });
    expect(human.stdout()).toContain("[process] pid 4242 hosts");
    expect(human.stdout()).toContain(
      `Hosting main checkout (${mainDir}); pass --source ./.foundry/marbles to host this worktree.`
    );
    expect(human.stdout()).toContain(
      "No model providers configured (detected: codex). Run 'marbles setup' to configure providers."
    );

    // --json stays strictly backward-compatible
    const jsonOut = await runStart({
      directory: worktreeDir,
      json: true,
      root: mainDir,
    });
    expect(JSON.parse(jsonOut.stdout())).toEqual({
      id: "ws-main",
      pid: 4242,
      root: mainDir,
      source: join(mainDir, ".foundry", "marbles"),
    });

    // Once providers are configured and --source is explicit, neither hint appears
    const applyYes = captureIo();
    await runCli(["setup", "providers", "--global", "--yes"], undefined, {
      interactive: false,
      io: applyYes.io,
    });
    const clean = await runStart({
      directory: worktreeDir,
      json: false,
      root: mainDir,
      sourceExplicit: true,
    });
    expect(clean.stdout()).not.toContain("No model providers configured");
    expect(clean.stdout()).not.toContain("Hosting main checkout");
  });
});
