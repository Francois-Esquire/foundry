import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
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

  const stray = join(blobsDir, randomUUID());
  writeFileSync(stray, "bytes no record names");

  const hosted = await HostedWorkspaces.open({
    artifacts: artifactsDir,
    marblesDir,
  });
  try {
    expect(existsSync(stray)).toBe(false);
    expect(existsSync(join(blobsDir, alphaBlobPath))).toBe(true);
    expect(existsSync(join(blobsDir, betaBlobPath))).toBe(true);
  } finally {
    await hosted.close();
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
