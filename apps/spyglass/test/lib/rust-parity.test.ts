import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assembleSurfaceReport } from "../../src/lib/assemble";
import { DATASET_FILES, lensFile } from "../../src/lib/dataset-layout";
import { LENS_IDS } from "../../src/lib/lenses/lens-types";
import { analyzePackageLocal } from "../../src/lib/package-local";
import type {
  SemanticsDeriver,
  SemanticsLocalAnalyzer,
} from "../../src/lib/semantics";
import { generateSemantics } from "../../src/lib/semantics";
import {
  canonicalizeSemanticsArtifact,
  listSemanticsFiles,
} from "../../src/lib/semantics-equivalence";
import type { SemanticsConfig } from "../../src/lib/semantics-types";
import { DEFAULT_CONFIGURATION } from "../../src/lib/spyglass-config";
import { deriveWorkspaceSurface } from "../../src/lib/workspace-derive";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const SEMANTICS_FIXTURE = join(import.meta.dirname, "fixtures", "semantics");
const LOCALITY_FIXTURE = join(import.meta.dirname, "fixtures", "locality");
const DETERMINISTIC_NOW = new Date("2027-01-01T00:00:00.000Z");
const IDENTIFIER_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const MODULE_SHARD_FILE = /^modules\/[^/]+\.json$/;
const MODULE_EDGE_SHARD_FILE = /^modules\/edges\/[^/]+\.json$/;
const INTERNALS_SHARD_FILE = /^internals\/[^/]+\.json$/;
const PACKAGE_REPORT_FILE = /^packages\/[^/]+(?<!\.projection)\.json$/;
const PACKAGE_PROJECTION_FILE = /^packages\/[^/]+\.projection\.json$/;
const MAX_EXEC_BUFFER = 32 * 1024 * 1024;

const PARITY_CONFIG: SemanticsConfig = {
  domains: [
    {
      domains: [
        {
          facets: ["packages/b"],
          name: "geometry",
          reason: "Shared shape primitives",
        },
      ],
      facets: ["apps/a"],
      name: "product",
      reason: "End-user product surface",
    },
    {
      facets: ["tooling/c"],
      name: "tooling",
    },
  ],
  exclude: [],
  history: { ...DEFAULT_CONFIGURATION.history },
  rules: [
    {
      effect: "require",
      operator: "internalize",
      subject: "packages/b",
    },
    {
      effect: "permit",
      operator: "internalize",
      subject: "tooling/c",
    },
  ],
};

interface ParityDifference {
  file: string;
  kind: "missing-rust" | "missing-ts" | "value";
  path: string;
  rust?: unknown;
  ts?: unknown;
}

const inProcessLocal: SemanticsLocalAnalyzer = (unit, context) =>
  Promise.resolve(
    analyzePackageLocal({
      root: context.root,
      target: unit.path,
      tsconfig: "tsconfig.json",
    })
  );

const inProcessDerive: SemanticsDeriver = async (locals, context) => {
  const derivation = await deriveWorkspaceSurface(locals, {
    now: context.now,
    root: context.root,
    tsconfig: "tsconfig.json",
  });
  return {
    reports: locals.map((local) => {
      const derived = derivation.packages[local.package.path];
      if (derived === undefined) {
        throw new Error(`no derivation for ${local.package.path}`);
      }
      return assembleSurfaceReport(local, derived);
    }),
    timing: derivation.timing,
  };
};

function rustEnv(): NodeJS.ProcessEnv {
  const home = process.env.HOME ?? "";
  const fallbackDirs = [
    "/opt/homebrew/opt/rustup/bin",
    ...(home === "" ? [] : [join(home, ".cargo", "bin")]),
  ];
  const currentPath = process.env.PATH ?? "";
  const entries = currentPath.split(delimiter).filter(Boolean);
  const merged = [
    ...fallbackDirs.filter((dir) => !entries.includes(dir)),
    ...entries,
  ];
  return { ...process.env, PATH: merged.join(delimiter) };
}

function dumpDatasetBinaryPath(): string {
  const envTarget = process.env.CARGO_TARGET_DIR;
  const targetDir =
    envTarget !== undefined && envTarget !== ""
      ? resolve(REPO_ROOT, envTarget)
      : join(REPO_ROOT, "target");
  const executable =
    process.platform === "win32" ? "dump_dataset.exe" : "dump_dataset";
  return join(targetDir, "debug", "examples", executable);
}

function newestRustSourceMtimeMs(root: string): number {
  let newest = 0;
  for (const topFile of ["Cargo.toml", "Cargo.lock"]) {
    const full = join(root, topFile);
    if (existsSync(full)) {
      newest = Math.max(newest, statSync(full).mtimeMs);
    }
  }
  const cratesDir = join(root, "crates");
  if (!existsSync(cratesDir)) {
    return newest;
  }
  const stack = [cratesDir];
  for (
    let current = stack.pop();
    current !== undefined;
    current = stack.pop()
  ) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === "target" || entry.name.startsWith(".")) {
        continue;
      }
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.name.endsWith(".rs") || entry.name.endsWith(".toml")) {
        newest = Math.max(newest, statSync(full).mtimeMs);
      }
    }
  }
  return newest;
}

function formatSubprocessError(label: string, error: unknown): Error {
  const details = error as { message?: string; stderr?: string };
  const stderr = details.stderr?.trim();
  const reason =
    stderr !== undefined && stderr !== ""
      ? stderr
      : (details.message ?? String(error));
  return new Error(`${label} failed:\n${reason}`, { cause: error });
}

function ensureDumpDatasetBinary(): string {
  const binary = dumpDatasetBinaryPath();
  const stale =
    !existsSync(binary) ||
    statSync(binary).mtimeMs < newestRustSourceMtimeMs(REPO_ROOT);
  if (stale) {
    try {
      execFileSync(
        "cargo",
        ["build", "-p", "spyglass-fs", "--example", "dump_dataset", "--locked"],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: rustEnv(),
          maxBuffer: MAX_EXEC_BUFFER,
          stdio: "pipe",
        }
      );
    } catch (error) {
      throw formatSubprocessError("cargo build dump_dataset", error);
    }
  }
  return binary;
}

/**
 * Artifacts intentionally excluded from the core Rust parity gate.
 *
 * - Visualization (`visualization/map.json`) belongs to the viewer
 *   manifestation rather than the core Rust analysis engine.
 */
function isOutOfScopeArtifact(file: string): boolean {
  return file === DATASET_FILES.visualization;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const REPORT_FINGERPRINT_HEX = /^[0-9a-f]{16}$/;

function normalizeArtifact(file: string, value: unknown): unknown {
  const canonical = canonicalizeSemanticsArtifact(file, value);
  if (
    file === DATASET_FILES.manifest &&
    isPlainRecord(canonical) &&
    isPlainRecord(canonical.files)
  ) {
    const { visualization: _visualization, ...files } = canonical.files;
    return { ...canonical, files };
  }
  if (
    file === DATASET_FILES.workspace &&
    isPlainRecord(canonical) &&
    Array.isArray(canonical.sources)
  ) {
    // Rust hashes the full canonical SurfaceReport while legacy TS hashes only
    // 7 aggregate summary fields. Validate fingerprint shape/uniqueness and
    // normalize reportId so every other workspace field stays 0-diff checked.
    const reportIds = new Set<string>();
    const normalizedSources = canonical.sources.map((source) => {
      if (!isPlainRecord(source) || typeof source.reportId !== "string") {
        return source;
      }
      expect(source.reportId).toMatch(REPORT_FINGERPRINT_HEX);
      reportIds.add(source.reportId);
      return { ...source, reportId: "<report-fingerprint>" };
    });
    expect(reportIds.size).toBe(canonical.sources.length);
    return { ...canonical, sources: normalizedSources };
  }
  return canonical;
}

function formatKeyPath(base: string, key: string): string {
  return IDENTIFIER_KEY.test(key)
    ? `${base}.${key}`
    : `${base}[${JSON.stringify(key)}]`;
}

function diffArrays(
  file: string,
  tsValue: unknown[],
  rustValue: unknown[],
  path: string,
  out: ParityDifference[]
): void {
  if (tsValue.length !== rustValue.length) {
    out.push({
      file,
      kind: "value",
      path: `${path}.length`,
      rust: rustValue.length,
      ts: tsValue.length,
    });
  }
  const shared = Math.min(tsValue.length, rustValue.length);
  for (let index = 0; index < shared; index += 1) {
    diffJson(file, tsValue[index], rustValue[index], `${path}[${index}]`, out);
  }
  for (let index = shared; index < tsValue.length; index += 1) {
    out.push({
      file,
      kind: "missing-rust",
      path: `${path}[${index}]`,
      ts: tsValue[index],
    });
  }
  for (let index = shared; index < rustValue.length; index += 1) {
    out.push({
      file,
      kind: "missing-ts",
      path: `${path}[${index}]`,
      rust: rustValue[index],
    });
  }
}

function diffObjects(
  file: string,
  tsRecord: Record<string, unknown>,
  rustRecord: Record<string, unknown>,
  path: string,
  out: ParityDifference[]
): void {
  const keys = [
    ...new Set([...Object.keys(tsRecord), ...Object.keys(rustRecord)]),
  ].sort();
  for (const key of keys) {
    const nextPath = formatKeyPath(path, key);
    if (!(key in tsRecord)) {
      out.push({
        file,
        kind: "missing-ts",
        path: nextPath,
        rust: rustRecord[key],
      });
    } else if (key in rustRecord) {
      diffJson(file, tsRecord[key], rustRecord[key], nextPath, out);
    } else {
      out.push({
        file,
        kind: "missing-rust",
        path: nextPath,
        ts: tsRecord[key],
      });
    }
  }
}

function diffJson(
  file: string,
  tsValue: unknown,
  rustValue: unknown,
  path: string,
  out: ParityDifference[]
): void {
  if (Array.isArray(tsValue) && Array.isArray(rustValue)) {
    diffArrays(file, tsValue, rustValue, path, out);
    return;
  }
  if (isPlainRecord(tsValue) && isPlainRecord(rustValue)) {
    diffObjects(file, tsValue, rustValue, path, out);
    return;
  }
  if (tsValue !== rustValue) {
    out.push({ file, kind: "value", path, rust: rustValue, ts: tsValue });
  }
}

function compareParityDatasets(
  tsDir: string,
  rustDir: string
): { comparedFiles: string[]; diffs: ParityDifference[] } {
  const tsFiles = listSemanticsFiles(tsDir).filter(
    (file) => !isOutOfScopeArtifact(file)
  );
  const rustFiles = listSemanticsFiles(rustDir).filter(
    (file) => !isOutOfScopeArtifact(file)
  );
  const comparedFiles = [...new Set([...tsFiles, ...rustFiles])].sort();
  const diffs: ParityDifference[] = [];

  for (const file of comparedFiles) {
    const tsPath = join(tsDir, file);
    const rustPath = join(rustDir, file);
    if (!existsSync(tsPath)) {
      diffs.push({
        file,
        kind: "missing-ts",
        path: "$",
        rust: "<file present>",
      });
      continue;
    }
    if (!existsSync(rustPath)) {
      diffs.push({
        file,
        kind: "missing-rust",
        path: "$",
        ts: "<file present>",
      });
      continue;
    }
    const tsJson = normalizeArtifact(
      file,
      JSON.parse(readFileSync(tsPath, "utf8"))
    );
    const rustJson = normalizeArtifact(
      file,
      JSON.parse(readFileSync(rustPath, "utf8"))
    );
    diffJson(file, tsJson, rustJson, "$", diffs);
  }

  return { comparedFiles, diffs };
}

function formatParityDiffs(diffs: readonly ParityDifference[]): string {
  return diffs
    .map((diff) => {
      if (diff.kind === "missing-ts") {
        return `  [${diff.file}] ${diff.path} (missing in TS): rust=${JSON.stringify(diff.rust)}`;
      }
      if (diff.kind === "missing-rust") {
        return `  [${diff.file}] ${diff.path} (missing in Rust): ts=${JSON.stringify(diff.ts)}`;
      }
      return `  [${diff.file}] ${diff.path}: ts=${JSON.stringify(diff.ts)} !== rust=${JSON.stringify(diff.rust)}`;
    })
    .join("\n");
}

describe("TS vs Rust full dataset parity (Items 1, 2 & 3)", () => {
  let dumpDatasetBinary = "";
  let sandboxDir = "";

  beforeAll(() => {
    dumpDatasetBinary = ensureDumpDatasetBinary();
    sandboxDir = realpathSync(mkdtempSync(join(tmpdir(), "spyglass-parity-")));
  }, 300_000);

  afterAll(() => {
    if (sandboxDir !== "") {
      rmSync(sandboxDir, { force: true, recursive: true });
    }
  });

  it("matches full dataset (manifest, workspace, concepts, projections, package surfaces, modules, all 10 lenses, and 6-stage internals) on the semantics fixture", async () => {
    const workspace = join(sandboxDir, "workspace");
    const tsOut = join(sandboxDir, "ts-dataset");
    const tsCache = join(sandboxDir, "ts-cache");
    const rustOut = join(sandboxDir, "rust-dataset");
    const configFile = join(sandboxDir, "config.json");

    cpSync(SEMANTICS_FIXTURE, workspace, { recursive: true });
    writeFileSync(configFile, JSON.stringify(PARITY_CONFIG, null, 2));

    const tsResult = await generateSemantics({
      analyzeLocal: inProcessLocal,
      cache: tsCache,
      config: PARITY_CONFIG,
      derive: inProcessDerive,
      internals: true,
      mode: "full",
      now: DETERMINISTIC_NOW,
      output: tsOut,
      root: workspace,
    });
    expect(
      tsResult.errors,
      "TS generateSemantics completed without errors"
    ).toEqual([]);

    try {
      execFileSync(
        dumpDatasetBinary,
        [
          workspace,
          rustOut,
          "--now",
          DETERMINISTIC_NOW.toISOString(),
          "--config-json",
          configFile,
        ],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: rustEnv(),
          maxBuffer: MAX_EXEC_BUFFER,
          stdio: "pipe",
        }
      );
    } catch (error) {
      throw formatSubprocessError("dump_dataset", error);
    }

    const { comparedFiles, diffs } = compareParityDatasets(tsOut, rustOut);

    expect(
      comparedFiles,
      "manifest.json included in parity comparison"
    ).toContain(DATASET_FILES.manifest);
    expect(
      comparedFiles,
      "dependencies/inventory.json included in parity comparison"
    ).toContain(DATASET_FILES.dependencyInventory);
    const rustManifest = JSON.parse(
      readFileSync(join(rustOut, DATASET_FILES.manifest), "utf8")
    ) as { files: { dependencyInventory?: string; visualization?: string } };
    expect(rustManifest.files.dependencyInventory).toBe(
      DATASET_FILES.dependencyInventory
    );
    expect(rustManifest.files.visualization).toBeUndefined();
    expect(
      comparedFiles,
      "workspace.json included in parity comparison"
    ).toContain(DATASET_FILES.workspace);
    expect(
      comparedFiles,
      "concepts/index.json included in parity comparison"
    ).toContain(DATASET_FILES.conceptIndex);
    for (const projectionFile of Object.values(DATASET_FILES.projections)) {
      expect(
        comparedFiles,
        `projection ${projectionFile} included in parity comparison`
      ).toContain(projectionFile);
    }
    expect(
      comparedFiles,
      "modules/index.json included in parity comparison"
    ).toContain(DATASET_FILES.moduleIndex);
    for (const lensId of LENS_IDS) {
      expect(
        comparedFiles,
        `lens ${lensId} included in parity comparison`
      ).toContain(lensFile(lensId));
    }
    expect(
      comparedFiles.filter((file) => PACKAGE_REPORT_FILE.test(file)).length,
      "per-package SurfaceReport JSON files included in parity comparison"
    ).toBeGreaterThan(0);
    expect(
      comparedFiles.filter((file) => PACKAGE_PROJECTION_FILE.test(file)).length,
      "per-package projection JSON files included in parity comparison"
    ).toBeGreaterThan(0);
    expect(
      comparedFiles.filter(
        (file) =>
          file !== DATASET_FILES.moduleIndex && MODULE_SHARD_FILE.test(file)
      ).length,
      "per-package module shards included in parity comparison"
    ).toBeGreaterThan(0);
    expect(
      comparedFiles.filter((file) => MODULE_EDGE_SHARD_FILE.test(file)).length,
      "per-package module edge shards included in parity comparison"
    ).toBeGreaterThan(0);
    expect(
      comparedFiles.filter((file) => INTERNALS_SHARD_FILE.test(file)).length,
      "per-package internals shards included in parity comparison"
    ).toBeGreaterThan(0);

    const parityLabel =
      diffs.length === 0
        ? "TS vs Rust parity"
        : `TS vs Rust parity (${diffs.length} differences across ${new Set(diffs.map((diff) => diff.file)).size} files)\n${formatParityDiffs(diffs)}`;
    expect(diffs, parityLabel).toEqual([]);
  }, 60_000);

  it("matches with real git history (churn, hotspots, couplings) and rich multi-package internals on the locality fixture", async () => {
    const workspace = join(sandboxDir, "locality-workspace");
    const tsOut = join(sandboxDir, "locality-ts-dataset");
    const tsCache = join(sandboxDir, "locality-ts-cache");
    const rustOut = join(sandboxDir, "locality-rust-dataset");
    const configFile = join(sandboxDir, "locality-config.json");

    cpSync(LOCALITY_FIXTURE, workspace, { recursive: true });

    const localityConfig: SemanticsConfig = {
      domains: [
        {
          facets: ["packages/core", "packages/store"],
          name: "foundation",
          reason: "Core domain and persistence",
        },
        {
          facets: ["packages/app", "packages/plug-a", "packages/plug-b"],
          name: "delivery",
        },
      ],
      exclude: [],
      history: { ...DEFAULT_CONFIGURATION.history },
      rules: [
        {
          effect: "permit",
          operator: "internalize",
          subject: "packages/core",
        },
      ],
    };
    writeFileSync(configFile, JSON.stringify(localityConfig, null, 2));

    // Seed a deterministic standalone git history with multiple commits & authors
    // to exercise frequent-change, proximity, hotspots, couplings, and module evolution.
    const runGit = (args: string[], author: string, isoDate: string): void => {
      execFileSync("git", ["-C", workspace, ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_DATE: isoDate,
          GIT_AUTHOR_EMAIL: `${author.toLowerCase()}@example.test`,
          GIT_AUTHOR_NAME: author,
          GIT_COMMITTER_DATE: isoDate,
          GIT_COMMITTER_EMAIL: `${author.toLowerCase()}@example.test`,
          GIT_COMMITTER_NAME: author,
        },
        stdio: "pipe",
      });
    };

    runGit(["init", "-q"], "Alice", "2026-10-01T12:00:00Z");
    runGit(["add", "."], "Alice", "2026-10-01T12:00:00Z");
    runGit(["commit", "-q", "-m", "initial"], "Alice", "2026-10-01T12:00:00Z");

    const appendComment = (relPath: string, note: string): void => {
      const full = join(workspace, relPath);
      const current = readFileSync(full, "utf8");
      writeFileSync(full, `${current}\n// ${note}\n`);
    };

    const commits: [string, string, string[]][] = [
      [
        "Alice",
        "2026-10-15T12:00:00Z",
        ["packages/core/src/domain.ts", "packages/core/src/helper.ts"],
      ],
      [
        "Bob",
        "2026-11-01T12:00:00Z",
        [
          "packages/core/src/domain.ts",
          "packages/core/src/helper.ts",
          "packages/app/src/index.ts",
        ],
      ],
      [
        "Alice",
        "2026-11-20T12:00:00Z",
        [
          "packages/core/src/domain.ts",
          "packages/core/src/helper.ts",
          "packages/app/src/index.ts",
        ],
      ],
      [
        "Bob",
        "2026-12-10T12:00:00Z",
        [
          "packages/core/src/domain.ts",
          "packages/core/src/repo.ts",
          "packages/app/src/index.ts",
        ],
      ],
    ];
    for (const [idx, [author, date, touched]] of commits.entries()) {
      for (const relPath of touched) {
        appendComment(relPath, `commit-${idx + 1}`);
      }
      runGit(["add", ...touched], author, date);
      runGit(["commit", "-q", "-m", `change-${idx + 1}`], author, date);
    }

    const tsResult = await generateSemantics({
      analyzeLocal: inProcessLocal,
      cache: tsCache,
      config: localityConfig,
      derive: inProcessDerive,
      internals: true,
      mode: "full",
      now: DETERMINISTIC_NOW,
      output: tsOut,
      root: workspace,
    });
    expect(
      tsResult.errors,
      "TS generateSemantics completed without errors on locality fixture"
    ).toEqual([]);

    try {
      execFileSync(
        dumpDatasetBinary,
        [
          workspace,
          rustOut,
          "--now",
          DETERMINISTIC_NOW.toISOString(),
          "--config-json",
          configFile,
        ],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: rustEnv(),
          maxBuffer: MAX_EXEC_BUFFER,
          stdio: "pipe",
        }
      );
    } catch (error) {
      throw formatSubprocessError("dump_dataset (locality)", error);
    }

    // Confirm git evolution data actually populated frequent-change and module shards.
    const frequentChange = JSON.parse(
      readFileSync(join(rustOut, lensFile("frequent-change")), "utf8")
    ) as { packages: { files: unknown[] }[] };
    expect(
      frequentChange.packages.some((pkg) => pkg.files.length > 0),
      "locality git fixture exercises non-empty frequent-change files"
    ).toBe(true);

    const { diffs } = compareParityDatasets(tsOut, rustOut);
    const parityLabel =
      diffs.length === 0
        ? "TS vs Rust parity (locality + git)"
        : `TS vs Rust parity (locality + git: ${diffs.length} differences across ${new Set(diffs.map((diff) => diff.file)).size} files)\n${formatParityDiffs(diffs)}`;
    expect(diffs, parityLabel).toEqual([]);
  }, 60_000);

  it("matches dependencies/inventory.json with bun.lock resolution, unsupported manifests, and static external import usage", async () => {
    const workspace = join(sandboxDir, "deps-workspace");
    const tsOut = join(sandboxDir, "deps-ts-dataset");
    const tsCache = join(sandboxDir, "deps-ts-cache");
    const rustOut = join(sandboxDir, "deps-rust-dataset");

    cpSync(SEMANTICS_FIXTURE, workspace, { recursive: true });
    writeFileSync(
      join(workspace, "package.json"),
      JSON.stringify(
        {
          devDependencies: { tooling: "1.0.0" },
          name: "deps-parity",
          private: true,
          workspaces: ["apps/*", "packages/*", "tooling/*"],
        },
        null,
        2
      )
    );
    writeFileSync(
      join(workspace, "apps/a/package.json"),
      JSON.stringify(
        {
          dependencies: {
            "@s/b": "workspace:*",
            "@scope/parent": "^1.0.0",
            drifted: "^2.0.0",
            zod: "^4.0.0",
          },
          exports: { ".": "./src/index.ts" },
          name: "@s/a",
          peerDependencies: { "opt-peer": "^1.0.0" },
          peerDependenciesMeta: { "opt-peer": { optional: true } },
          private: true,
        },
        null,
        2
      )
    );
    writeFileSync(
      join(workspace, "apps/a/src/external-use.ts"),
      'import { z } from "zod";\nimport type { ZodType } from "zod/v4";\nexport const schema = z;\nexport type Schema = ZodType;\n'
    );
    const lockJson = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "deps-parity",
      "devDependencies": { "tooling": "1.0.0" }
    },
    "apps/a": {
      "name": "@s/a",
      "dependencies": {
        "@s/b": "workspace:*",
        "@scope/parent": "^1.0.0",
        "drifted": "^1.0.0",
        "zod": "^4.0.0"
      },
      "peerDependencies": { "opt-peer": "^1.0.0" }
    },
    "packages/b": { "name": "@s/b" },
    "tooling/c": { "name": "@s/c" }
  },
  "packages": {
    "zod": ["zod@4.0.0", "", { "dependencies": { "alpha": "^1.0.0" } }],
    "@scope/parent": [
      "@scope/parent@1.0.0",
      "",
      {
        "dependencies": { "@scope/child": "^1.0.0" },
        "peerDependencies": { "opt-peer": "^1.0.0" },
        "optionalPeers": ["opt-peer"]
      }
    ],
    "@scope/parent/@scope/child": ["@scope/child@1.2.3", "", {}],
    "alpha": ["alpha@1.0.0", "", {}],
    "tooling": ["tooling@1.0.0", "", { "dependencies": { "alpha": "^1.0.0" } }],
    "@s/a": ["@s/a@workspace:apps/a"],
    "@s/b": ["@s/b@workspace:packages/b"],
    "@s/c": ["@s/c@workspace:tooling/c"],
  }
}`;
    writeFileSync(
      join(workspace, "bun.lock"),
      `// lockfile comment\n${lockJson}\n`
    );

    for (const includeInternals of [true, false]) {
      const suffix = includeInternals ? "with-internals" : "no-internals";
      const runTsOut = `${tsOut}-${suffix}`;
      const runTsCache = `${tsCache}-${suffix}`;
      const runRustOut = `${rustOut}-${suffix}`;

      const tsResult = await generateSemantics({
        analyzeLocal: inProcessLocal,
        cache: runTsCache,
        config: DEFAULT_CONFIGURATION,
        derive: inProcessDerive,
        internals: includeInternals,
        mode: "full",
        now: DETERMINISTIC_NOW,
        output: runTsOut,
        root: workspace,
      });
      expect(tsResult.errors).toEqual([]);

      const rustArgs = [
        workspace,
        runRustOut,
        "--now",
        DETERMINISTIC_NOW.toISOString(),
        ...(includeInternals ? [] : ["--no-internals"]),
      ];
      try {
        execFileSync(dumpDatasetBinary, rustArgs, {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: rustEnv(),
          maxBuffer: MAX_EXEC_BUFFER,
          stdio: "pipe",
        });
      } catch (error) {
        throw formatSubprocessError(`dump_dataset (${suffix})`, error);
      }

      const tsInventory = normalizeArtifact(
        DATASET_FILES.dependencyInventory,
        JSON.parse(
          readFileSync(
            join(runTsOut, DATASET_FILES.dependencyInventory),
            "utf8"
          )
        )
      );
      const rustInventory = normalizeArtifact(
        DATASET_FILES.dependencyInventory,
        JSON.parse(
          readFileSync(
            join(runRustOut, DATASET_FILES.dependencyInventory),
            "utf8"
          )
        )
      );
      const diffs: ParityDifference[] = [];
      diffJson(
        DATASET_FILES.dependencyInventory,
        tsInventory,
        rustInventory,
        "$",
        diffs
      );
      expect(
        diffs,
        diffs.length === 0
          ? `0-diff dependency inventory (${suffix})`
          : formatParityDiffs(diffs)
      ).toEqual([]);
    }
  }, 60_000);
});
