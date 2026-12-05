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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { main, parseArguments, UsageError } from "../../src/host/cli";
import { exportViewer } from "../../src/host/export";
import { scan } from "../../src/host/scan";
import { serve } from "../../src/host/serve";
import { walkWorkspace } from "../../src/host/walk";
import {
  DatasetNotFoundError,
  DatasetReplacedError,
} from "../../src/web/data/dataset-reader";

const FIXTURE = resolve(import.meta.dirname, "../fixtures/semantics");

let tempDir = "";
let workspace = "";
let state = "";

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
            subject: "packages/a",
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
  it("walks workspace files respecting .gitignore and static config.json", () => {
    const walked = walkWorkspace(workspace);
    expect(walked.config).toEqual({
      exclude: ["packages/docs-only"],
      rules: [
        { effect: "require", operator: "internalize", subject: "packages/a" },
      ],
    });
    expect(walked.files["package.json"]).toBeDefined();
    expect(walked.files["ignored-dir/skip.ts"]).toBeUndefined();
    expect(walked.files[".foundry/spyglass/config.json"]).toBeUndefined();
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
    expect(full.manifest.schemaVersion).toBe(5);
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

  it("parses CLI arguments and runs scan, report, lens, check, and export", async () => {
    expect(parseArguments(["--help"])).toEqual({ command: "help" });
    expect(parseArguments(["--version"])).toEqual({ command: "version" });
    expect(() => parseArguments(["--unknown-flag"])).toThrow(UsageError);
    expect(() => parseArguments(["lens", "not-a-lens"])).toThrow(UsageError);
    expect(() => parseArguments(["export"])).toThrow(UsageError);

    const cliState = join(tempDir, "cli-state");
    expect(
      await main(["scan", workspace, "--state", cliState, "--quiet"])
    ).toBe(0);
    expect(await main(["report", "@s/a", workspace, "--state", cliState])).toBe(
      0
    );
    expect(
      await main([
        "lens",
        "package-sizes",
        workspace,
        "--state",
        cliState,
        "--json",
      ])
    ).toBe(0);
    const checkExit = await main([
      "check",
      workspace,
      "--state",
      cliState,
      "--json",
    ]);
    expect([0, 3]).toContain(checkExit);

    const viewerDir = resolve(import.meta.dirname, "../../dist/web");
    if (existsSync(join(viewerDir, "index.html"))) {
      const site = join(tempDir, "exported-site");
      const exported = await exportViewer(workspace, site, { state: cliState });
      expect(existsSync(join(exported.directory, "index.html"))).toBe(true);
      expect(
        JSON.parse(
          readFileSync(join(exported.directory, "data/manifest.json"), "utf8")
        ).schemaVersion
      ).toBe(5);
    }
  });
});
