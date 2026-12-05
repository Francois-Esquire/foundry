import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HELP, main, parseArguments, UsageError } from "../../src/host/cli";
import { exportViewer } from "../../src/host/export";
import { collectGitHistory } from "../../src/host/git";
import { scan } from "../../src/host/scan";
import { serve } from "../../src/host/serve";
import { workspaceState } from "../../src/host/state";
import { walkWorkspace } from "../../src/host/walk";
import {
  DatasetNotFoundError,
  DatasetReplacedError,
} from "../../src/web/data/dataset-reader";
import { DATASET_SCHEMA_VERSION } from "../../src/web/data/wire-types";

const FIXTURE = resolve(import.meta.dirname, "../fixtures/semantics");
const CLI_DOC = resolve(
  import.meta.dirname,
  "../../../documentation/research/spyglass/reference/cli.md"
);
const LENS_MARKDOWN_PREFIX = /^# package-sizes\n\n```json\n/;
const USAGE_BLOCK = /## Usage\n\n```text\n([\s\S]*?)```/;

let tempDir = "";
let workspace = "";
let state = "";

async function runCli(argv: string[]): Promise<{
  code: number;
  stderr: string;
  stdout: string;
}> {
  let stdout = "";
  let stderr = "";
  const outSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
  const errSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
  try {
    const code = await main(argv);
    return { code, stderr, stdout };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "spyglass-host-"));
  workspace = join(tempDir, "workspace");
  state = join(tempDir, "state");
  cpSync(FIXTURE, workspace, { recursive: true });
  mkdirSync(join(workspace, ".foundry/spyglass"), { recursive: true });
  writeFileSync(
    join(workspace, ".foundry/spyglass/config.json"),
    JSON.stringify(
      {
        exclude: ["packages/docs-only"],
        rules: [
          {
            effect: "require",
            operator: "internalize",
            subject: "packages/b",
          },
        ],
      },
      null,
      2
    )
  );
  writeFileSync(join(workspace, ".gitignore"), "ignored-dir/\n");
  mkdirSync(join(workspace, "ignored-dir"), { recursive: true });
  writeFileSync(
    join(workspace, "ignored-dir/skip.ts"),
    "export const x = 1;\n"
  );
});

afterAll(() => {
  if (tempDir) {
    rmSync(tempDir, { force: true, recursive: true });
  }
});

describe("Spyglass WASM host & CLI", () => {
  it("walks workspace files respecting .gitignore, static config.json, and legacy config rejection", () => {
    const walked = walkWorkspace(workspace);
    expect(walked.config).toEqual({
      exclude: ["packages/docs-only"],
      rules: [
        { effect: "require", operator: "internalize", subject: "packages/b" },
      ],
    });
    expect(walked.files["package.json"]).toBeDefined();
    expect(walked.files["ignored-dir/skip.ts"]).toBeUndefined();
    expect(walked.files[".foundry/spyglass/config.json"]).toBeUndefined();

    const legacyTs = join(tempDir, "legacy-ts-config");
    mkdirSync(join(legacyTs, ".foundry/spyglass"), { recursive: true });
    writeFileSync(
      join(legacyTs, ".foundry/spyglass/index.ts"),
      "export default { exclude: [] };\n"
    );
    expect(() => walkWorkspace(legacyTs)).toThrow("no longer supported");

    const legacyFoundry = join(tempDir, "legacy-foundry-config");
    mkdirSync(legacyFoundry, { recursive: true });
    writeFileSync(
      join(legacyFoundry, "foundry.config.json"),
      JSON.stringify({ semantics: { exclude: ["packages/x"] } })
    );
    expect(() => walkWorkspace(legacyFoundry)).toThrow("no longer supported");
  });

  it("collects git metadata cleanly on a newly initialized repository with no commits", () => {
    const repo = join(tempDir, "unborn-git");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    writeFileSync(join(repo, "index.ts"), "export const x = 1;\n");
    execFileSync("git", ["add", "index.ts"], { cwd: repo, stdio: "ignore" });

    const history = collectGitHistory(repo);
    expect(history.unavailableReason).toBeUndefined();
    expect(history.git).toEqual({
      log: "",
      shallow: false,
      trackedFiles: ["index.ts"],
    });
  });

  it("scans, publishes atomically, reads pinned artifacts, detects replacement, and runs package-only scan", async () => {
    const phases: string[] = [];
    const full = await scan(workspace, {
      onProgress: (event) => phases.push(event.phase),
      state,
    });
    expect(phases).toEqual(
      expect.arrayContaining(["walk", "git", "discover", "prepare", "write"])
    );
    expect(full.manifest.schemaVersion).toBe(DATASET_SCHEMA_VERSION);
    expect(full.manifest.coverage).toBe("complete");
    expect(full.manifest.packages.map((pkg) => pkg.id)).toEqual([
      "@s/a",
      "@s/b",
      "@s/c",
    ]);
    expect(existsSync(join(full.output, "dependencies/inventory.json"))).toBe(
      true
    );

    const internals = await full.internals("@s/a");
    expect(internals.topology.package.id).toBe("@s/a");
    const report = await full.packageReport("@s/a");
    expect(report.target.name).toBe("@s/a");
    expect(report.summary.totalSymbols).toBeGreaterThan(0);
    const wsReport = await full.workspaceReport();
    expect(wsReport.workspace.packageCount).toBe(3);

    const light = await scan.workspace(workspace, { state });
    expect(
      light.manifest.packages.every((pkg) => pkg.internals === undefined)
    ).toBe(true);
    await expect(full.internals("@s/a")).rejects.toBeInstanceOf(
      DatasetReplacedError
    );

    const fresh = await scan.package(workspace, "@s/a");
    expect(Object.keys(fresh).sort()).toEqual([
      "locality",
      "primitives",
      "responsibilities",
      "review",
      "rewiring",
      "topology",
    ]);
  });

  it("reports DatasetNotFoundError when serving an unscanned workspace", async () => {
    const emptyState = join(tempDir, "empty-state");
    await expect(
      serve(workspace, { port: 0, state: emptyState })
    ).rejects.toBeInstanceOf(DatasetNotFoundError);
  });

  it("parses CLI arguments and runs scan, report, lens, check, and export with verified output", async () => {
    expect(parseArguments(["--help"])).toEqual({ command: "help" });
    expect(parseArguments(["--version"])).toEqual({ command: "version" });
    expect(() => parseArguments(["--unknown-flag"])).toThrow(UsageError);
    expect(() => parseArguments(["lens", "not-a-lens"])).toThrow(UsageError);
    expect(() => parseArguments(["export"])).toThrow(UsageError);
    expect(() => parseArguments(["serve", "--port", "99999"])).toThrow(
      UsageError
    );
    expect(parseArguments(["scan", "--format", "json"])).toMatchObject({
      command: "scan",
      json: true,
    });
    expect((await runCli(["serve", "--port", "99999"])).code).toBe(2);

    const cliState = join(tempDir, "cli-state");
    const scanOut = await runCli([
      "scan",
      workspace,
      "--state",
      cliState,
      "--format",
      "json",
    ]);
    expect(scanOut.code).toBe(0);
    const scannedPayload = JSON.parse(scanOut.stdout) as {
      manifest: { packages: { id: string; modules: { count: number } }[] };
      output: string;
    };
    const aModules =
      scannedPayload.manifest.packages.find((pkg) => pkg.id === "@s/a")?.modules
        .count ?? 0;
    expect(aModules).toBeGreaterThan(0);

    const reportOut = await runCli([
      "report",
      "@s/a",
      workspace,
      "--state",
      cliState,
    ]);
    expect(reportOut.code).toBe(0);
    expect(reportOut.stdout).toContain("Target  @s/a");
    expect(reportOut.stdout).toContain(`Modules ${aModules}`);

    const lensJson = await runCli([
      "lens",
      "package-sizes",
      workspace,
      "--state",
      cliState,
      "--json",
    ]);
    expect(lensJson.code).toBe(0);
    expect(lensJson.stdout).toContain('"@s/a"');

    const lensMd = await runCli([
      "lens",
      "package-sizes",
      workspace,
      "--state",
      cliState,
      "--format",
      "markdown",
    ]);
    expect(lensMd.code).toBe(0);
    expect(lensMd.stdout).toMatch(LENS_MARKDOWN_PREFIX);

    const workspaceReport = await runCli([
      "report",
      workspace,
      "--state",
      cliState,
    ]);
    expect(workspaceReport.code).toBe(0);
    expect(workspaceReport.stdout).toContain("Packages");

    expect(() =>
      parseArguments(["report", "--json", "--format", "text"], tempDir)
    ).toThrow(UsageError);
    expect(() =>
      parseArguments(["report", "--format", "text", "--json"], tempDir)
    ).toThrow(UsageError);
    expect(() => parseArguments(["scan", "--port", "1234"], tempDir)).toThrow(
      UsageError
    );
    expect(() => parseArguments(["report", "--no-open"], tempDir)).toThrow(
      UsageError
    );
    expect(() =>
      parseArguments(["serve", "--format", "json"], tempDir)
    ).toThrow(UsageError);
    expect(() => parseArguments(["--json"], tempDir)).toThrow(UsageError);

    const cliDoc = readFileSync(CLI_DOC, "utf8");
    const docMatch = USAGE_BLOCK.exec(cliDoc);
    expect(docMatch?.[1]).toBe(HELP);

    const wsState = await workspaceState(workspace, cliState);
    const abandonedStage = join(wsState.directory, ".stage-abandoned-test");
    mkdirSync(abandonedStage, { recursive: true });
    writeFileSync(join(abandonedStage, "stale.txt"), "stale");
    await scan(workspace, { state: cliState });
    expect(existsSync(abandonedStage)).toBe(false);

    const cleanCheck = await runCli([
      "check",
      workspace,
      "--state",
      cliState,
      "--json",
    ]);
    const cleanData = JSON.parse(cleanCheck.stdout) as {
      violations: unknown[];
    };
    expect(cleanData.violations).toEqual([]);
    expect(cleanCheck.code).toBe(0);

    const ruleWorkspace = join(tempDir, "rule-violation-workspace");
    cpSync(FIXTURE, ruleWorkspace, { recursive: true });
    writeFileSync(
      join(ruleWorkspace, "packages/b/src/index.ts"),
      `${readFileSync(join(ruleWorkspace, "packages/b/src/index.ts"), "utf8")}\nexport const unusedPublicExport = 42;\n`
    );
    mkdirSync(join(ruleWorkspace, ".foundry/spyglass"), { recursive: true });
    writeFileSync(
      join(ruleWorkspace, ".foundry/spyglass/config.json"),
      JSON.stringify({
        rules: [
          {
            effect: "require",
            operator: "internalize",
            subject: "packages/b",
          },
        ],
      })
    );
    const ruleScan = await runCli([
      "scan",
      ruleWorkspace,
      "--state",
      cliState,
      "--quiet",
    ]);
    expect(ruleScan.code).toBe(0);
    const checkOut = await runCli([
      "check",
      ruleWorkspace,
      "--state",
      cliState,
      "--json",
    ]);
    const checkData = JSON.parse(checkOut.stdout) as {
      violations: unknown[];
    };
    expect(checkData.violations.length).toBeGreaterThan(0);
    expect(checkOut.code).toBe(3);

    const site = join(tempDir, "exported-site");
    const exported = await exportViewer(workspace, site, { state: cliState });
    expect(existsSync(join(exported.directory, "index.html"))).toBe(true);
    expect(
      JSON.parse(
        readFileSync(join(exported.directory, "data/manifest.json"), "utf8")
      ).schemaVersion
    ).toBe(DATASET_SCHEMA_VERSION);
  });
});
