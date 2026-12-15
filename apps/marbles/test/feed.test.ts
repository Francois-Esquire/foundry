import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { artifact, feed, run, step, workflow } from "@foundry.sh/marbles";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { localFeedPayload } from "~/host/feed-media";
import type { Engine } from "~/lib/engine";
import { feedEntry, feedPublisher } from "~/lib/feed";
import { artifactMediaRef, feedQuestionSchema } from "~/lib/feed/entry";
import type { FeedEntrySnapshot } from "~/lib/feed/read";
import { feedReader, formatPosted } from "~/lib/feed/read";
import { feedRouter } from "~/lib/feed/route";
import type { Suspension } from "~/lib/runs/queue";
import { createLog, formatLogValues } from "~/lib/shared/log";
import { dispatchCommand } from "~/process/contract";
import { registerSetupStep, SETUP_STEP } from "~/workspace/setup-step";

import type { TestEngineOptions } from "./helpers/engine";
import { startEngine, testEngine } from "./helpers/engine";
import type { FeedStore } from "./helpers/feed";
import { openFeed } from "./helpers/feed";

const MISSING_TITLE = /feed entries need a title/;
const UNREADABLE_MEDIA = /cannot read media/;
const NOTE_TOO_LONG = /under 2000/;
const NOT_A_CHOICE = /Choose one of: yes, no/;
const NO_LONGER_WAITING = /no longer waiting/;
const CANCELLED = /cancelled/;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64"
);

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "marbles-feed-"));
});

afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

function workspace(id = "ws-a", path = join(root, "project")) {
  return { id, root: path };
}

function engineOver(
  store: FeedStore,
  options: TestEngineOptions = {}
): Promise<Engine> {
  return startEngine({
    artifacts: store.artifacts,
    root,
    workspaceId: "ws-a",
    ...options,
  });
}

describe("feed posts", () => {
  it("validate where the step called them and resolve media from the workspace", async () => {
    expect(() =>
      localFeedPayload({ key: "k", kind: "result", title: " " }, root)
    ).toThrow(MISSING_TITLE);
    expect(() =>
      localFeedPayload(
        { key: "k", kind: "result", media: ["missing.png"], title: "T" },
        root
      )
    ).toThrow(UNREADABLE_MEDIA);
    await writeFile(join(root, "chart.png"), PNG);
    expect(
      localFeedPayload(
        { key: "k", kind: "result", media: ["chart.png"], title: "T" },
        root
      ).media
    ).toEqual([join(root, "chart.png")]);
  });
});

describe("feed store", () => {
  it("publishes an Artifact per key and updates it when the key repeats", async () => {
    const store = openFeed(join(root, "artifacts"), workspace());
    const source = { definition: "summary", path: ["summary"], runId: "rn-1" };
    const first = await store.publisher.publish(
      {
        body: "draft",
        key: "report",
        kind: "result",
        media: [],
        title: "Draft",
      },
      source
    );
    const second = await store.publisher.publish(
      {
        body: "final",
        key: "report",
        kind: "result",
        media: [],
        title: "Final",
      },
      source
    );
    expect(second).toBe(first);

    const entries = await store.read();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      body: "# Final\n\nfinal\n",
      definition: "summary",
      run: "rn-1",
      step: "summary",
      title: "Final",
      workspace: { id: "ws-a", name: "project" },
    });
  });

  it("copies media into the entry and loads images for the reader", async () => {
    const chart = join(root, "chart.png");
    const clip = join(root, "clip.mp4");
    await writeFile(chart, PNG);
    await writeFile(clip, "not really a video");
    const store = openFeed(join(root, "artifacts"), workspace());
    await store.publisher.publish(
      {
        body: "![chart](media/chart.png)",
        key: "chart",
        kind: "result",
        media: [chart, clip],
        title: "Chart",
      },
      { definition: "plot", path: ["plot"], runId: "rn-2" }
    );
    await rm(chart);

    const [entry] = await store.read();
    expect(entry?.media.map(({ kind, path }) => ({ kind, path }))).toEqual([
      { kind: "image", path: "media/chart.png" },
      { kind: "video", path: "media/clip.mp4" },
    ]);
    expect(Buffer.from(entry?.media[0]?.bytes ?? [])).toEqual(PNG);
  });

  it("shares one store across workspaces and processes, newest first", async () => {
    const artifacts = join(root, "artifacts");
    const a = openFeed(artifacts, workspace("ws-a", join(root, "alpha")));
    const b = openFeed(artifacts, workspace("ws-b", join(root, "beta")));
    const post = (title: string) => ({
      body: "",
      key: title,
      kind: "milestone" as const,
      media: [],
      title,
    });
    await a.publisher.publish(post("older"), {
      definition: "d",
      path: ["d"],
      runId: "rn-a",
    });
    await b.publisher.publish(post("newer"), {
      definition: "d",
      path: ["d"],
      runId: "rn-b",
    });

    const entries = await openFeed(artifacts, workspace()).read();
    expect(entries.map((entry) => [entry.title, entry.workspace.name])).toEqual(
      [
        ["newer", "beta"],
        ["older", "alpha"],
      ]
    );
  });
});

describe("engine", () => {
  it("attributes a step's reports to its run and step before the run settles", async () => {
    const store = openFeed(undefined, workspace());
    const summarize = step("summarize")
      .input(z.object({ text: z.string() }))
      .do(async (input) => {
        await feed.post({
          caption: input.text,
          key: "summary",
          title: "Summary",
        });
        return input.text;
      });
    const engine = await engineOver(store, {
      collect: [summarize],
      print: () => undefined,
    });

    const launched = await engine.launch<string>("summarize", {
      text: "all good",
    });
    await expect(launched.result).resolves.toBe("all good");
    await engine.stop();

    const [entry] = await store.read();
    expect(entry).toMatchObject({
      body: "# Summary\n\nall good\n",
      definition: "summarize",
      kind: "result",
      run: launched.id,
      step: "summarize",
    });
    await engine.dispose();
  });

  it("supports feed.post options (caption, milestone, images, video, key upsert, and all artifact forms)", async () => {
    const store = openFeed(undefined, workspace());
    const diskImage = join(root, "disk-chart.png");
    const diskVideo = join(root, "demo.mp4");
    await writeFile(diskImage, PNG);
    await writeFile(diskVideo, "fake video bytes");

    const namedReport = artifact({ name: "named-report", type: "text/plain" });
    const unwritten = artifact({ name: "unwritten", type: "text/plain" });

    const publishAll = step("publish-all").do(async () => {
      // 1. Milestone with upsert key
      await feed.post({
        caption: "Draft progress",
        key: "progress",
        milestone: true,
        title: "Progress v1",
      });
      await feed.post({
        caption: "Updated progress",
        key: "progress",
        milestone: true,
        title: "Progress v2",
      });

      // 2. Ambient artifact unpopulated: passing `artifact` omits link cleanly
      expect(artifact.populated).toBe(false);
      await feed.post({
        artifact,
        caption: "Before any files were written",
        key: "before-files",
        title: "Before Files",
      });

      // 3. Populate ambient artifact (single-file + multi-file merge) and attach with artifact-backed image
      await artifact.write("notes.md", "# Notes\nLine 1");
      await artifact.write({
        "metrics.json": JSON.stringify({ ok: true }),
        "shots/preview.png": PNG,
      });
      expect(artifact.populated).toBe(true);
      await feed.post({
        artifact,
        caption: "Ambient post with artifact image and workspace video",
        images: ["shots/preview.png", diskImage],
        key: "ambient-post",
        title: "Ambient Post",
        video: diskVideo,
      });

      // 4. Declared ArtifactInstance attachment (and unwritten refusal)
      await expect(
        feed.post({ artifact: unwritten, title: "Should fail" })
      ).rejects.toThrow('artifact "unwritten" has no written version yet');

      const declaredVersion = await namedReport.write({
        "summary.txt": "declared content",
      });
      await feed.post({
        artifact: namedReport,
        caption: "Attached by instance",
        key: "declared-post",
        title: "Declared Post",
      });

      // 5. Explicit ArtifactVersion attachment
      await feed.post({
        artifact: declaredVersion,
        caption: "Attached by version",
        key: "version-post",
        title: "Version Post",
      });

      return {
        ambientFiles: await artifact.files(),
        ambientId: artifact.id,
        ambientNotes: await artifact.readText("notes.md"),
        declaredArtifactId: declaredVersion.artifactId,
        declaredContentId: declaredVersion.id,
      };
    });

    const engine = await engineOver(store, {
      collect: [namedReport, unwritten, publishAll],
      print: () => undefined,
    });

    const launched = await engine.launch<{
      ambientFiles: readonly string[];
      ambientId: string | null;
      ambientNotes: string | undefined;
      declaredArtifactId: string;
      declaredContentId: string;
    }>("publish-all", {});
    const out = await launched.result;
    await engine.stop();

    expect(out.ambientFiles, "merged ambient files").toEqual([
      "metrics.json",
      "notes.md",
      "shots/preview.png",
    ]);
    expect(out.ambientNotes, "readText from ambient artifact").toBe(
      "# Notes\nLine 1"
    );

    const entries = await store.read();
    const byTitle = new Map(entries.map((item) => [item.title, item]));

    expect(byTitle.has("Progress v1"), "upserted milestone replaced").toBe(
      false
    );
    expect(byTitle.get("Progress v2"), "upserted milestone").toMatchObject({
      body: "# Progress v2\n\nUpdated progress\n",
      kind: "milestone",
    });

    expect(
      byTitle.get("Before Files")?.artifact,
      "unpopulated ambient artifact omitted"
    ).toBeUndefined();

    const ambientPost = byTitle.get("Ambient Post");
    expect(ambientPost, "ambient post linked").toMatchObject({
      artifact: { artifactId: out.ambientId },
      body: "# Ambient Post\n\nAmbient post with artifact image and workspace video\n",
      kind: "result",
    });
    expect(
      ambientPost?.media.map(({ kind, path }) => ({ kind, path })),
      "artifact-backed image + disk image + disk video"
    ).toEqual([
      { kind: "image", path: "media/preview.png" },
      { kind: "image", path: "media/disk-chart.png" },
      { kind: "video", path: "media/demo.mp4" },
    ]);
    expect(Buffer.from(ambientPost?.media[0]?.bytes ?? [])).toEqual(PNG);

    expect(byTitle.get("Declared Post")?.artifact, "declared link").toEqual({
      artifactId: out.declaredArtifactId,
      contentId: out.declaredContentId,
    });
    expect(byTitle.get("Version Post")?.artifact, "version link").toEqual({
      artifactId: out.declaredArtifactId,
      contentId: out.declaredContentId,
    });

    await engine.dispose();
  });

  it("shares one durable ambient artifact across workflow steps, parallel writes, and ask suspensions, isolated per run", async () => {
    const store = openFeed(undefined, workspace());

    const plan = step("plan")
      .input(z.object({ label: z.string() }))
      .do(async ({ label }) => {
        const initiallyPopulated = artifact.populated;
        await artifact.write("plan.md", `plan:${label}`);
        return {
          artifactId: artifact.id,
          initiallyPopulated,
          workflowArtifactId: workflow.artifact?.id ?? null,
        };
      });

    const branchA = step("branch-a").do(async () => {
      await artifact.write("parallel/a.txt", "from-a");
      return "a";
    });

    const branchB = step("branch-b").do(async () => {
      await artifact.write({
        "parallel/b.txt": "from-b",
        "parallel/plot.png": PNG,
      });
      return "b";
    });

    const finish = step("finish").do(async () => {
      const approval = await run.ask.approval({ title: "Publish bundle?" });
      const filesAfterResume = await artifact.files();
      const planText = await artifact.readText("plan.md");
      await artifact.write("decision.txt", approval.approved ? "yes" : "no");
      await feed.post({
        artifact: workflow.artifact ?? undefined,
        caption: `Published after approval (${planText})`,
        images: ["parallel/plot.png"],
        title: `Bundle ${planText}`,
      });
      return {
        approved: approval.approved,
        artifactId: artifact.id,
        filesAfterResume,
        finalFiles: await artifact.files(),
        planned: workflow.results.get(plan),
      };
    });

    const pipeline = workflow("bundle-pipeline")
      .input(z.object({ label: z.string() }))
      .next(plan)
      .parallel([branchA, branchB])
      .next(finish, () => ({}));

    const engine = await engineOver(store, {
      askable: true,
      collect: [plan, branchA, branchB, finish, pipeline],
      print: () => undefined,
    });

    const runOne = await engine.launch<{
      approved: boolean;
      artifactId: string | null;
      filesAfterResume: readonly string[];
      finalFiles: readonly string[];
      planned: {
        artifactId: string | null;
        initiallyPopulated: boolean;
        workflowArtifactId: string | null;
      };
    }>("bundle-pipeline", { label: "v1" });

    await expect
      .poll(
        async () =>
          (await store.read()).filter((e) => e.input?.status === "open").length,
        { timeout: 5000 }
      )
      .toBe(1);
    const open = (await store.read()).find((e) => e.input?.status === "open");
    if (!open) {
      throw new Error("expected open approval");
    }
    await engine.answer(open.id, "approve");

    const resultOne = await runOne.result;
    expect(
      resultOne.planned.initiallyPopulated,
      "lazy before first write"
    ).toBe(false);
    expect(
      resultOne.planned.workflowArtifactId,
      "workflow.artifact matches artifact.id"
    ).toBe(resultOne.planned.artifactId);
    expect(resultOne.artifactId, "same ambient artifact across steps").toBe(
      resultOne.planned.artifactId
    );
    expect(
      resultOne.filesAfterResume,
      "parallel writes merged and preserved across suspension"
    ).toEqual([
      "parallel/a.txt",
      "parallel/b.txt",
      "parallel/plot.png",
      "plan.md",
    ]);
    expect(resultOne.finalFiles, "post-resume write merged").toEqual([
      "decision.txt",
      "parallel/a.txt",
      "parallel/b.txt",
      "parallel/plot.png",
      "plan.md",
    ]);

    // Second run gets its own isolated ambient artifact
    const runTwo = await engine.launch<{
      artifactId: string | null;
      finalFiles: readonly string[];
    }>("bundle-pipeline", { label: "v2" });
    await expect
      .poll(
        async () =>
          (await store.read()).filter((e) => e.input?.status === "open").length,
        { timeout: 5000 }
      )
      .toBe(1);
    const openTwo = (await store.read()).find(
      (e) => e.input?.status === "open"
    );
    if (!openTwo) {
      throw new Error("expected second open approval");
    }
    await engine.answer(openTwo.id, "approve");
    const resultTwo = await runTwo.result;
    expect(resultTwo.artifactId, "distinct artifact per run").not.toBe(
      resultOne.artifactId
    );

    const posts = (await store.read()).filter((e) => e.kind === "result");
    expect(posts.map((p) => p.title).sort()).toEqual([
      "Bundle plan:v1",
      "Bundle plan:v2",
    ]);
    expect(
      posts.every((p) => p.media.length === 1 && p.media[0]?.kind === "image"),
      "artifact-backed image loaded on each post"
    ).toBe(true);

    await engine.stop();
    await engine.dispose();
  });

  it("never rolls back the ambient artifact pointer when a parallel branch replays after a sibling wrote a newer version", async () => {
    const store = openFeed(undefined, workspace());
    let bWritten = false;

    const branchA = step("branch-a").do(async () => {
      await artifact.write("a.txt", "from-a");
      await run.ask.approval({ title: "Continue branch A?" });
      const files = await artifact.files();
      const bText = await artifact.readText("b.txt");
      const versionId = run.artifact?.versionId;
      const resolved = await run.artifact?.resolve();
      await feed.post({
        artifact,
        caption: `files=${files.join(",")}`,
        title: "After Replay",
      });
      return {
        bText,
        files,
        resolvedContentId: resolved?.contentId,
        versionId,
      };
    });

    const branchB = step("branch-b").do(async () => {
      await artifact.write("b.txt", "from-b");
      bWritten = true;
      return "done-b";
    });

    const parallelWf = workflow("parallel-replay").parallel([branchA, branchB]);

    const engine = await engineOver(store, {
      askable: true,
      collect: [branchA, branchB, parallelWf],
      print: () => undefined,
    });

    const launched = await engine.launch<
      readonly [
        {
          bText: string | undefined;
          files: readonly string[];
          resolvedContentId: string | undefined;
          versionId: string | undefined;
        },
        string,
      ]
    >("parallel-replay", {});

    await expect
      .poll(
        async () =>
          bWritten &&
          (await store.read()).some((e) => e.input?.status === "open"),
        { timeout: 5000 }
      )
      .toBe(true);
    const open = (await store.read()).find((e) => e.input?.status === "open");
    if (!open) {
      throw new Error("expected open approval");
    }
    await engine.answer(open.id, "approve");

    const [resultA] = await launched.result;
    expect(resultA.files, "sibling write preserved after replay").toEqual([
      "a.txt",
      "b.txt",
    ]);
    expect(resultA.bText, "sibling file readable after replay").toBe("from-b");
    expect(
      resultA.versionId,
      "persisted versionId matches live head instead of stale frozen revision"
    ).toBe(resultA.resolvedContentId);

    const post = (await store.read()).find((e) => e.title === "After Replay");
    expect(post?.body).toContain("files=a.txt,b.txt");
    expect(post?.artifact).toBeDefined();

    await engine.stop();
    await engine.dispose();
  });

  it("claims feed.post occurrence keys synchronously before awaits and serializes reads/resolve behind queued writes", async () => {
    const store = openFeed(undefined, workspace());

    const concurrent = step("concurrent-push").do(async () => {
      // Unawaited write raced against feed.post({ artifact, images }) + a second fast feed.post
      await Promise.all([
        artifact.write("chart.png", PNG),
        feed.post({
          artifact,
          caption: "First call (waits on queued write)",
          images: ["chart.png"],
          title: "First",
        }),
        feed.post({
          caption: "Second call (resolves immediately)",
          title: "Second",
        }),
      ]);
      return await artifact.files();
    });

    const engine = await engineOver(store, {
      collect: [concurrent],
      print: () => undefined,
    });

    const launched = await engine.launch<readonly string[]>(
      "concurrent-push",
      {}
    );
    await expect(launched.result).resolves.toEqual(["chart.png"]);
    await engine.stop();

    const entries = await store.read();
    const byTitle = new Map(entries.map((e) => [e.title, e]));
    expect(
      byTitle.size,
      "both concurrent pushes keep distinct keys without overwriting"
    ).toBe(2);
    expect(
      byTitle.get("First")?.artifact,
      "waited for queued write"
    ).toBeDefined();
    expect(
      byTitle.get("First")?.media.map(({ kind, path }) => ({ kind, path }))
    ).toEqual([{ kind: "image", path: "media/chart.png" }]);
    expect(Buffer.from(byTitle.get("First")?.media[0]?.bytes ?? [])).toEqual(
      PNG
    );
    expect(byTitle.get("Second")?.body).toContain(
      "Second call (resolves immediately)"
    );

    await engine.dispose();
  });

  it("fails closed on missing artifact media instead of falling back to disk readMedia", async () => {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const created = await artifacts.create({
      entries: { "present.txt": { bytes: "ok", mime: "text/plain" } },
      name: "bundle",
      type: "application/vnd.foundry.run-artifact",
    });
    const contentId = created.content?.id;
    if (!contentId) {
      throw new Error("expected artifact content");
    }

    let diskReadCalled = false;
    const publisher = feedPublisher(
      artifacts,
      { id: "ws-a", name: "a", root },
      {
        readMedia: () => {
          diskReadCalled = true;
          return Promise.resolve(new Uint8Array(PNG));
        },
      }
    );

    await expect(
      publisher.publish(
        {
          artifact: { artifactId: created.id, contentId },
          body: "missing image",
          key: "missing",
          kind: "result",
          media: [artifactMediaRef("missing.png")],
          title: "Missing Artifact Media",
        },
        { definition: "d", path: ["d"], runId: "rn-1" }
      )
    ).rejects.toThrow('cannot read artifact media "missing.png"');
    expect(diskReadCalled, "disk readMedia was never called").toBe(false);
  });

  it("preserves explicit artifact: refs, rejects mismatched artifact links, supports ambiguous 1-arg batch writes, and keeps earlier post snapshots across multi-approval replays", async () => {
    const store = openFeed(undefined, workspace());
    const other = artifact({ name: "other-art", type: "text/plain" });

    const multi = step("multi-checks").do(async () => {
      // #9: 1-arg ambient batch containing keys named kind/id/name/type
      await artifact.write({
        id: "1",
        kind: "artifact",
        name: "a",
        type: "b",
      });
      const v1 = await artifact.write("pic.png", PNG);

      // #2: explicit artifact: ref preserved through Node resolver
      await feed.post({
        artifact,
        caption: "first snapshot",
        images: ["artifact:pic.png"],
        title: "Snapshot 1",
      });

      // #8: mismatched { artifactId, contentId } rejected
      const otherVersion = await other.write({ "x.txt": "other" });
      await expect(
        feed.post({
          artifact: { artifactId: v1.artifactId, contentId: otherVersion.id },
          title: "Mismatched",
        })
      ).rejects.toThrow("does not belong to artifact");

      await run.ask.approval({ key: "a1", title: "First approval?" });
      const v2 = await artifact.write("later.txt", "after-a1");
      await run.ask.approval({ key: "a2", title: "Second approval?" });
      return { v1Id: v1.id, v2Id: v2.id };
    });

    const engine = await engineOver(store, {
      askable: true,
      collect: [other, multi],
      print: () => undefined,
    });

    const launched = await engine.launch<{ v1Id: string; v2Id: string }>(
      "multi-checks",
      {}
    );

    const answerNext = async (title: string) => {
      await expect
        .poll(
          async () =>
            (await store.read()).some(
              (e) => e.title === title && e.input?.status === "open"
            ),
          { timeout: 5000 }
        )
        .toBe(true);
      const entry = (await store.read()).find(
        (e) => e.title === title && e.input?.status === "open"
      );
      if (!entry) {
        throw new Error(`expected open approval ${title}`);
      }
      await engine.answer(entry.id, "approve");
    };

    await answerNext("First approval?");
    await answerNext("Second approval?");
    const { v1Id, v2Id } = await launched.result;
    expect(v2Id).not.toBe(v1Id);

    const entries = await store.read();
    const snap1 = entries.find((e) => e.title === "Snapshot 1");
    expect(
      snap1?.artifact?.contentId,
      "pre-approval post retains original v1 snapshot after second replay"
    ).toBe(v1Id);
    expect(snap1?.media.map((m) => m.path)).toEqual(["media/pic.png"]);
    expect(Buffer.from(snap1?.media[0]?.bytes ?? [])).toEqual(PNG);

    await engine.stop();
    await engine.dispose();
  });
});

describe("questions", () => {
  function askingStep() {
    const store = openFeed(undefined, workspace());
    const deploy = step("deploy")
      .input(z.object({ version: z.string() }))
      .do(async (input) => {
        const answer = await run.ask.question({
          body: `Deploy ${input.version}?`,
          choices: ["yes", "no"],
          key: "confirm",
          title: "Deploy?",
        });
        return `${input.version}:${answer}`;
      });
    return { deploy, store };
  }

  async function openQuestion(read: () => Promise<FeedEntrySnapshot[]>) {
    const deadline = Date.now() + 3000;
    for (;;) {
      const entry = (await read()).find(
        (item) => item.input?.status === "open"
      );
      if (entry || Date.now() > deadline) {
        return entry;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it("pause the run on an open entry and resume it with the answer", async () => {
    const { deploy, store } = askingStep();
    const engine = await engineOver(store, {
      askable: true,
      collect: [deploy],
      print: () => undefined,
    });
    const launched = await engine.launch<string>("deploy", { version: "v2" });
    const question = await openQuestion(store.read);
    expect(question).toMatchObject({
      input: { choices: ["yes", "no"], mode: "question", status: "open" },
      kind: "input",
      run: launched.id,
      step: "deploy",
      title: "Deploy?",
    });
    expect(question?.body).toContain("Deploy v2?");
    if (!question) {
      throw new Error("expected an open question");
    }

    await expect(engine.answer(question.id, "maybe")).rejects.toThrow(
      NOT_A_CHOICE
    );
    await expect(
      engine.answer(question.id, { choice: "maybe", note: "x" })
    ).rejects.toThrow(NOT_A_CHOICE);
    await expect(
      engine.answer(question.id, { choice: "yes", note: "n".repeat(2001) })
    ).rejects.toThrow(NOTE_TOO_LONG);
    await engine.answer(question.id, "yes");
    await expect(launched.result).resolves.toBe("v2:yes");
    const [answered] = await store.read();
    expect(answered?.input).toEqual({
      answer: "yes",
      choices: ["yes", "no"],
      mode: "question",
      revision: 0,
      status: "answered",
      suspensionId: question.input?.suspensionId,
    });
    expect(question.input?.suspensionId).toBeTruthy();
    expect(answered?.body).toContain("> Answered: yes");
    await expect(engine.answer(question.id, "no")).rejects.toThrow(
      NO_LONGER_WAITING
    );
    await engine.stop();
    await engine.dispose();
  });

  it("cancel the run when nothing in the process can answer", async () => {
    const { deploy, store } = askingStep();
    const lines: string[] = [];
    const engine = await engineOver(store, {
      collect: [deploy],
      print: (line) => lines.push(line),
    });
    await expect(engine.run("deploy", { version: "v2" })).rejects.toThrow(
      CANCELLED
    );
    const [entry] = await store.read();
    expect(entry?.input?.status).toBe("cancelled");
    expect(lines.join("\n")).toContain('"Deploy?" needs an answer');
    await engine.stop();
    await engine.dispose();
  });

  it("mark open questions cancelled when the engine stops", async () => {
    const { deploy, store } = askingStep();
    const engine = await engineOver(store, {
      askable: true,
      collect: [deploy],
      print: () => undefined,
    });
    const launched = await engine.launch<string>("deploy", { version: "v2" });
    launched.result.catch(() => undefined);
    await openQuestion(store.read);
    await engine.stop({ cancel: true });
    const [entry] = await store.read();
    expect(entry?.input?.status).toBe("cancelled");
    await engine.dispose();
  });

  it("binds approval cards to immutable suspensionId and revision so stale cards cannot approve replaced requests", async () => {
    const store = openFeed(undefined, workspace());
    const suspensions = new Map<string, Suspension>();
    const resolved: {
      readonly expectedRevision: number | undefined;
      readonly id: string;
      readonly resolution: unknown;
    }[] = [];

    const makeSuspension = (
      id: string,
      title: string,
      revision = 0,
      status: Suspension["status"] = "pending"
    ): Suspension => ({
      id,
      kind: "marbles.feed.input",
      request: {
        body: `Body for ${title}`,
        choices: ["approve", "reject"],
        key: "deploy",
        mode: "approval",
        title,
      },
      revision,
      runId: "rn-stale-approval",
      status,
      stepPath: ["deploy"],
    });

    const queue = {
      cancelRun: async () => undefined,
      on: () => () => undefined,
      resolve: async (
        id: string,
        resolution: unknown,
        options?: { readonly expectedRevision?: number }
      ) => {
        const current = suspensions.get(id);
        if (current?.status !== "pending") {
          throw new Error("not pending");
        }
        if (
          options?.expectedRevision !== undefined &&
          current.revision !== options.expectedRevision
        ) {
          const error = new Error("stale");
          error.name = "StaleSuspensionRevisionError";
          throw error;
        }
        resolved.push({
          expectedRevision: options?.expectedRevision,
          id,
          resolution,
        });
        suspensions.set(id, {
          ...current,
          revision: current.revision + 1,
          status: "resolved",
        });
      },
      suspension: async (id: string) => suspensions.get(id),
      suspensions: async () =>
        [...suspensions.values()].filter((s) => s.status === "pending"),
    };

    const makeRouter = () =>
      feedRouter({
        askable: true,
        durable: true,
        entry: (id) => feedEntry(store.artifacts, id),
        feed: store.publisher,
        print: () => undefined,
        queue,
      });

    const router = makeRouter();
    suspensions.set("susp-1", makeSuspension("susp-1", "Deploy staging", 0));
    await router.publishPending("deploy", "rn-stale-approval");

    const firstCard = (await store.read()).find(
      (item) => item.input?.suspensionId === "susp-1"
    );
    expect(firstCard, "first approval card bound to susp-1").toMatchObject({
      input: { revision: 0, status: "open", suspensionId: "susp-1" },
      title: "Deploy staging",
    });
    if (!firstCard) {
      throw new Error("expected first approval card");
    }

    suspensions.set(
      "susp-1",
      makeSuspension("susp-1", "Deploy staging", 1, "cancelled")
    );
    suspensions.set("susp-2", makeSuspension("susp-2", "Deploy PRODUCTION", 0));
    await router.publishPending("deploy", "rn-stale-approval");

    const entries = await store.read();
    const secondCard = entries.find(
      (item) => item.input?.suspensionId === "susp-2"
    );
    expect(secondCard, "replacement card bound to susp-2").toMatchObject({
      input: { revision: 0, status: "open", suspensionId: "susp-2" },
      title: "Deploy PRODUCTION",
    });
    expect(
      secondCard?.id,
      "distinct feed IDs per suspensionId even when key repeats"
    ).not.toBe(firstCard.id);
    if (!secondCard) {
      throw new Error("expected second approval card");
    }

    await expect(router.answer(firstCard.id, "approve")).rejects.toThrow(
      NO_LONGER_WAITING
    );
    const restarted = makeRouter();
    await expect(restarted.answer(firstCard.id, "approve")).rejects.toThrow(
      NO_LONGER_WAITING
    );

    const legacyCardId = await store.publisher.publishInput(
      {
        body: "Legacy card without suspensionId",
        choices: ["approve", "reject"],
        key: "deploy",
        mode: "approval",
        title: "Deploy staging",
      },
      { definition: "deploy", path: ["deploy"], runId: "rn-stale-approval" },
      { status: "open" }
    );
    await expect(
      restarted.answer(legacyCardId, "approve"),
      "legacy open card without suspensionId fails closed"
    ).rejects.toThrow(NO_LONGER_WAITING);

    await expect(
      router.answer(secondCard.id, "approve", {
        expectedRevision: 0,
        suspensionId: "susp-1",
      })
    ).rejects.toThrow(NO_LONGER_WAITING);
    await expect(
      router.answer(secondCard.id, "approve", {
        expectedRevision: 1,
        suspensionId: "susp-2",
      })
    ).rejects.toThrow(NO_LONGER_WAITING);
    expect(resolved, "no stale call resolved any suspension").toEqual([]);

    await dispatchCommand(
      "feed.answer",
      {
        answer: "approve",
        entryId: secondCard.id,
        expectedRevision: 0,
        suspensionId: "susp-2",
        workspace: "ws-a",
      },
      {
        "feed.answer": async ({
          answer,
          entryId,
          expectedRevision,
          suspensionId,
        }) => {
          await router.answer(entryId, answer, {
            ...(expectedRevision === undefined ? {} : { expectedRevision }),
            ...(suspensionId === undefined ? {} : { suspensionId }),
          });
          return null;
        },
      }
    );
    expect(resolved).toEqual([
      { expectedRevision: 0, id: "susp-2", resolution: "approve" },
    ]);
  });
});

describe("abandoned questions", () => {
  it("preserves live delivery through answer updates and deferred permission across restart", async () => {
    const location = join(root, "artifacts");
    const store = openFeed(location, workspace());
    const source = { definition: "d", path: ["d"], runId: "rn-1" };
    const question = feedQuestionSchema.parse({
      choices: ["Approve once", "Allow for this session", "Deny"],
      delivery: "live",
      key: "live",
      mode: "approval",
      title: "Allow tool?",
    });
    const live = await store.publisher.publishInput(question, source, {
      status: "open",
    });
    const deferred = await store.publisher.publishInput(
      { ...question, delivery: "deferred", key: "future" },
      source,
      { status: "open" }
    );
    const reopened = openFeed(location, workspace());
    expect(
      (await reopened.read()).find((entry) => entry.id === live)?.input
        ?.delivery
    ).toBe("live");
    await reopened.publisher.publishInput(question, source, {
      answer: "Approve once",
      status: "answered",
    });
    expect(
      (await reopened.read()).find((entry) => entry.id === live)?.input
    ).toMatchObject({
      answer: "Approve once",
      delivery: "live",
      status: "answered",
    });
    const abandoned = await reopened.publisher.publishInput(
      { ...question, key: "abandoned-live" },
      source,
      { status: "open" }
    );
    const sweeper = feedPublisher(
      reopened.artifacts,
      { ...workspace(), name: "a" },
      { gone: () => true }
    );
    expect(await sweeper.cancelAbandoned()).toBe(1);
    expect(
      (await reopened.read()).find((entry) => entry.id === abandoned)?.input
    ).toMatchObject({ delivery: "live", status: "cancelled" });
    expect(
      (await reopened.read()).find((entry) => entry.id === deferred)?.input
    ).toMatchObject({ delivery: "deferred", status: "open" });
  });

  it("cancel open questions whose process exited and keep live ones", async () => {
    const artifacts = new Artifacts({
      store: new MemoryArtifactStore(),
    });
    const site = { id: "ws-a", name: "a", root };
    const question = (key: string) => ({
      body: `Context for ${key}`,
      choices: ["yes", "no"],
      key,
      mode: "question" as const,
      title: key,
    });
    const source = { definition: "d", path: ["d"], runId: "rn-1" };
    await feedPublisher(artifacts, site, {
      owner: { pid: 111, started: null },
    }).publishInput(question("crashed"), source, { status: "open" });
    await feedPublisher(artifacts, site, {
      owner: { pid: 222, started: null },
    }).publishInput(question("running"), source, { status: "open" });

    const sweeper = feedPublisher(artifacts, site, {
      gone: (owner) => owner.pid !== 222,
    });
    await expect(sweeper.cancelAbandoned()).resolves.toBe(1);
    await expect(sweeper.cancelAbandoned()).resolves.toBe(0);

    const entries = await feedReader(artifacts)();
    const status = Object.fromEntries(
      entries.map((entry) => [entry.title, entry.input?.status])
    );
    expect(status).toEqual({ crashed: "cancelled", running: "open" });
    const crashed = entries.find((entry) => entry.title === "crashed");
    expect(crashed?.body).toContain("Context for crashed");
    expect(crashed?.body).toContain("> No longer waiting");
  });
});

describe("onboarding", () => {
  it("posts the setup milestone from its own run", async () => {
    const store = openFeed(undefined, workspace());
    const engine = testEngine({ artifacts: store.artifacts, root });
    registerSetupStep(engine);
    await engine.start();
    await engine.run(SETUP_STEP, {
      configPath: join(root, "marbles.config.ts"),
      draft: {
        instructions: "",
        name: "summarize-codebase",
      },
      root,
    });
    await engine.stop();

    const [entry] = await store.read();
    expect(entry).toMatchObject({
      kind: "milestone",
      step: SETUP_STEP,
    });
    expect(entry?.body).toContain("`summarize-codebase`");
  });
});

describe("log", () => {
  it("formats any value and routes each level", () => {
    const lines: [string, string][] = [];
    const log = createLog((level, message) => lines.push([level, message]));
    log("count", 3, { nested: { ok: true } });
    log.warn(new Error("careful"));
    expect(lines[0]).toEqual(["info", "count 3 { nested: { ok: true } }"]);
    expect(lines[1]?.[0]).toBe("warn");
    expect(lines[1]?.[1]).toContain("Error: careful");
    expect(formatLogValues([])).toBe("");
  });
});

describe("posted times", () => {
  it("show the time today and the date otherwise", () => {
    const now = new Date(2026, 8, 22, 18, 0);
    expect(formatPosted(new Date(2026, 8, 22, 9, 5), now)).toBe("09:05");
    expect(formatPosted(new Date(2026, 8, 21, 14, 30), now)).toBe(
      "Sep 21 14:30"
    );
  });
});
