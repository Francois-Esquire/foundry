import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Artifacts } from "@foundry/artifacts";
import { blobFiles } from "@foundry/artifacts/node";
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite";
import { afterEach, expect, it } from "vitest";
import { initializeDatabase } from "~/database/open";
import { CrashRecovery } from "~/lib/recovery";
import { HarnessActivities } from "~/lib/sandbox/activities";
import { artifactBlobsPath, databasePath } from "~/paths";
import { HostedWorkspaces } from "~/workspace/hosted";
import { testEngine } from "../helpers/engine";

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

it("keeps other scopes' blobs intact during per-workspace start and prunes only unreferenced blobs across scopes on host open", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crash-artifacts-"));
  made.push(dir);
  const marblesDir = join(dir, "marbles");
  const artifactsDir = join(dir, "artifacts");
  const blobsDir = artifactBlobsPath(artifactsDir);
  mkdirSync(marblesDir, { recursive: true });

  const opened = await initializeDatabase(databasePath(marblesDir));
  let alphaBlobPath: string;
  let betaBlobPath: string;
  try {
    const files = blobFiles(blobsDir);
    const alphaStore = new SqliteArtifactStore({
      database: opened.database,
      scope: "ws-alpha",
    });
    const betaStore = new SqliteArtifactStore({
      database: opened.database,
      scope: "ws-beta",
    });
    const alphaArtifacts = new Artifacts({ files, store: alphaStore });
    const betaArtifacts = new Artifacts({ files, store: betaStore });

    const alpha = await alphaArtifacts.create({
      entries: { "a.txt": { bytes: "from alpha" } },
      name: "alpha",
      type: "text/plain",
    });
    const beta = await betaArtifacts.create({
      entries: { "b.txt": { bytes: "from beta" } },
      name: "beta",
      type: "text/plain",
    });
    const alphaNode = alpha.content?.tree["a.txt"];
    const betaNode = beta.content?.tree["b.txt"];
    if (
      alphaNode?.type !== "file" ||
      alphaNode.blob === undefined ||
      betaNode?.type !== "file" ||
      betaNode.blob === undefined
    ) {
      throw new Error("Expected blob-backed artifact entries");
    }
    alphaBlobPath = (await alphaStore.getBlob(alphaNode.blob))?.path ?? "";
    betaBlobPath = (await betaStore.getBlob(betaNode.blob))?.path ?? "";
    expect(existsSync(join(blobsDir, alphaBlobPath))).toBe(true);
    expect(existsSync(join(blobsDir, betaBlobPath))).toBe(true);

    const engine = testEngine({ artifacts: alphaArtifacts });
    await engine.start();
    try {
      expect(existsSync(join(blobsDir, alphaBlobPath))).toBe(true);
      expect(existsSync(join(blobsDir, betaBlobPath))).toBe(true);
    } finally {
      await engine.dispose();
    }
  } finally {
    opened.close();
  }

  const staleStray = join(blobsDir, randomUUID());
  const freshStray = join(blobsDir, randomUUID());
  writeFileSync(staleStray, "stale bytes no record names");
  writeFileSync(freshStray, "fresh bytes within grace window");
  const staleTime = new Date(Date.now() - 120_000);
  utimesSync(staleStray, staleTime, staleTime);

  const hosted = await HostedWorkspaces.open({
    artifacts: artifactsDir,
    marblesDir,
  });
  try {
    expect(existsSync(staleStray)).toBe(false);
    expect(existsSync(freshStray)).toBe(true);
    expect(existsSync(join(blobsDir, alphaBlobPath))).toBe(true);
    expect(existsSync(join(blobsDir, betaBlobPath))).toBe(true);
  } finally {
    await hosted.close();
  }
});

it("migrates legacy per-scope blob files into the shared flat blobs directory on host open", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crash-legacy-blobs-"));
  made.push(dir);
  const marblesDir = join(dir, "marbles");
  const artifactsDir = join(dir, "artifacts");
  const blobsDir = artifactBlobsPath(artifactsDir);
  mkdirSync(marblesDir, { recursive: true });

  const opened = await initializeDatabase(databasePath(marblesDir));
  let legacyBlobName: string;
  let contentId: string;
  try {
    const files = blobFiles(blobsDir);
    const store = new SqliteArtifactStore({
      database: opened.database,
      scope: "ws-legacy",
    });
    const artifacts = new Artifacts({ files, store });
    const created = await artifacts.create({
      entries: { "note.txt": { bytes: "legacy payload" } },
      name: "legacy",
      type: "text/plain",
    });
    const { content, contentId: createdContentId } = created;
    const node = content?.tree["note.txt"];
    if (
      createdContentId === null ||
      node?.type !== "file" ||
      node.blob === undefined
    ) {
      throw new Error("Expected blob-backed artifact entry");
    }
    contentId = createdContentId;
    legacyBlobName = (await store.getBlob(node.blob))?.path ?? "";
  } finally {
    opened.close();
  }

  const legacyScopeDir = join(artifactsDir, "ws-legacy");
  const legacyScopeBlobs = join(legacyScopeDir, "blobs");
  mkdirSync(legacyScopeBlobs, { recursive: true });
  renameSync(
    join(blobsDir, legacyBlobName),
    join(legacyScopeBlobs, legacyBlobName)
  );
  rmSync(blobsDir, { force: true, recursive: true });

  const conflictBlobName = randomUUID();
  const secondScopeBlobs = join(artifactsDir, "ws-other", "blobs");
  const secondStaging = join(secondScopeBlobs, ".staging", "keep");
  mkdirSync(secondStaging, { recursive: true });
  writeFileSync(join(secondScopeBlobs, conflictBlobName), "legacy-duplicate");
  mkdirSync(blobsDir, { recursive: true });
  writeFileSync(join(blobsDir, conflictBlobName), "existing-destination");

  const symlinkTargetScope = join(dir, "external-legacy-scope");
  const symlinkTargetBlobs = join(symlinkTargetScope, "blobs");
  const symlinkedBlobName = randomUUID();
  mkdirSync(symlinkTargetBlobs, { recursive: true });
  writeFileSync(join(symlinkTargetBlobs, symlinkedBlobName), "symlinked-scope");
  const symlinkScopePath = join(artifactsDir, "ws-linked");
  symlinkSync(symlinkTargetScope, symlinkScopePath);

  const externalBlobsTarget = join(dir, "external-blobs-dir");
  const symlinkedBlobsFile = randomUUID();
  mkdirSync(externalBlobsTarget, { recursive: true });
  writeFileSync(
    join(externalBlobsTarget, symlinkedBlobsFile),
    "symlinked-blobs"
  );
  const linkedBlobsScope = join(artifactsDir, "ws-linked-blobs");
  mkdirSync(linkedBlobsScope, { recursive: true });
  const linkedBlobsPath = join(linkedBlobsScope, "blobs");
  symlinkSync(externalBlobsTarget, linkedBlobsPath);

  const hosted = await HostedWorkspaces.open({
    artifacts: artifactsDir,
    marblesDir,
  });
  try {
    expect(existsSync(join(blobsDir, legacyBlobName))).toBe(true);
    expect(existsSync(legacyScopeDir)).toBe(false);
    expect(existsSync(secondStaging)).toBe(true);
    expect(readFileSync(join(blobsDir, conflictBlobName), "utf8")).toBe(
      "existing-destination"
    );
    expect(readFileSync(join(blobsDir, symlinkedBlobName), "utf8")).toBe(
      "symlinked-scope"
    );
    expect(lstatSync(symlinkScopePath).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(blobsDir, symlinkedBlobsFile), "utf8")).toBe(
      "symlinked-blobs"
    );
    expect(lstatSync(linkedBlobsPath).isSymbolicLink()).toBe(true);

    const store = new SqliteArtifactStore({
      database: hosted.database,
      scope: "ws-legacy",
    });
    const artifacts = new Artifacts({ files: blobFiles(blobsDir), store });
    const file = await artifacts.readFile(contentId as never, "note.txt");
    expect(new TextDecoder().decode(file?.blob)).toBe("legacy payload");
  } finally {
    await hosted.close();
  }
});

it("preserves another profile's committed blobs when a second marblesDir shares the same artifacts directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "crash-shared-artifacts-"));
  made.push(dir);
  const firstMarblesDir = join(dir, "profile-a");
  const secondMarblesDir = join(dir, "profile-b");
  const sharedArtifacts = join(dir, "shared-artifacts");
  const blobsDir = artifactBlobsPath(sharedArtifacts);
  mkdirSync(firstMarblesDir, { recursive: true });
  mkdirSync(secondMarblesDir, { recursive: true });

  let committedBlobName: string;
  let contentId: string;
  const firstDb = await initializeDatabase(databasePath(firstMarblesDir));
  try {
    const store = new SqliteArtifactStore({
      database: firstDb.database,
      scope: "ws-a",
    });
    const artifacts = new Artifacts({ files: blobFiles(blobsDir), store });
    const created = await artifacts.create({
      entries: { "report.txt": { bytes: "profile-a committed data" } },
      name: "report",
      type: "text/plain",
    });
    const { content, contentId: createdContentId } = created;
    const node = content?.tree["report.txt"];
    if (
      createdContentId === null ||
      node?.type !== "file" ||
      node.blob === undefined
    ) {
      throw new Error("Expected blob-backed artifact entry");
    }
    contentId = createdContentId;
    committedBlobName = (await store.getBlob(node.blob))?.path ?? "";
  } finally {
    firstDb.close();
  }

  const staleTime = new Date(Date.now() - 120_000);
  utimesSync(join(blobsDir, committedBlobName), staleTime, staleTime);

  const secondBeforeOwner = await HostedWorkspaces.open({
    artifacts: sharedArtifacts,
    marblesDir: secondMarblesDir,
  });
  try {
    expect(existsSync(join(blobsDir, committedBlobName))).toBe(true);
  } finally {
    await secondBeforeOwner.close();
  }

  const firstHosted = await HostedWorkspaces.open({
    artifacts: sharedArtifacts,
    marblesDir: firstMarblesDir,
  });
  await firstHosted.close();

  const secondHosted = await HostedWorkspaces.open({
    artifacts: sharedArtifacts,
    marblesDir: secondMarblesDir,
  });
  try {
    expect(existsSync(join(blobsDir, committedBlobName))).toBe(true);
  } finally {
    await secondHosted.close();
  }

  const verifyFirst = await HostedWorkspaces.open({
    artifacts: sharedArtifacts,
    marblesDir: firstMarblesDir,
  });
  try {
    const artifacts = new Artifacts({
      files: blobFiles(blobsDir),
      store: new SqliteArtifactStore({
        database: verifyFirst.database,
        scope: "ws-a",
      }),
    });
    const read = await artifacts.readFile(contentId as never, "report.txt");
    expect(new TextDecoder().decode(read?.blob)).toBe(
      "profile-a committed data"
    );
  } finally {
    await verifyFirst.close();
  }
});

it("reports a part that fails and goes on to the next", async () => {
  const lines: string[] = [];
  const activities = new HarnessActivities();
  const recovery = new CrashRecovery({
    activities: {
      closeOut: (ended) => {
        lines.push(`ended: ${String(ended("gone"))}`);
        return activities.closeOut(ended);
      },
    } as HarnessActivities,
    artifacts: { recover: () => Promise.reject(new Error("disk is gone")) },
    containers: () => Promise.reject(new Error("never opened")),
    executions: () => [],
    print: (line) => lines.push(line),
  });
  const { report } = await recovery.recover(() => Promise.resolve([]));
  expect(lines).toEqual([
    "ended: true",
    "[recovery] artifacts: failed, Error: disk is gone",
  ]);
  expect(report.steps).toEqual([
    {
      detail: "no recovery records kept here",
      outcome: "skipped",
      step: "processes",
    },
    {
      detail: "no container holders kept here",
      outcome: "skipped",
      step: "containers",
    },
    { detail: "0 run(s) closed out", outcome: "done", step: "runs" },
    {
      detail: "0 harness activity(ies) closed out",
      outcome: "done",
      step: "activities",
    },
    { detail: "Error: disk is gone", outcome: "failed", step: "artifacts" },
  ]);
});
