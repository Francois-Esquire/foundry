import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GitHub, Manifest } from "release-please";
import { parseConventionalCommits } from "release-please/build/src/commit";
import { buildStrategy } from "release-please/build/src/factory";
import type { PullRequest } from "release-please/build/src/pull-request";
import type { ReleasePullRequest } from "release-please/build/src/release-pull-request";
import { PullRequestBody } from "release-please/build/src/util/pull-request-body";
import { PullRequestTitle } from "release-please/build/src/util/pull-request-title";
import { TagName } from "release-please/build/src/util/tag-name";
import { Version } from "release-please/build/src/version";
import { expect, test, vi } from "vitest";
import { WorkspacePlugin } from "../workspace-plugin";

const ROOT = resolve(import.meta.dirname, "../../../..");

test("existing release PRs receive file fixes even when release notes are unchanged", async () => {
  const github = await GitHub.create({
    defaultBranch: "main",
    owner: "test",
    repo: "test",
  });
  const reader = vi
    .spyOn(github, "getFileContentsOnBranch")
    .mockImplementation(async (path) => {
      const parsedContent = readFileSync(join(ROOT, path), "utf8");
      return {
        content: Buffer.from(parsedContent).toString("base64"),
        mode: "100644",
        parsedContent,
        sha: "a".repeat(40),
      };
    });
  const version = Version.parse("0.0.1");
  const proposal: ReleasePullRequest = {
    body: new PullRequestBody([
      {
        component: "marbles",
        notes: "## 0.0.1 (2026-10-14)\n\n### Bug Fixes\n\n* Same notes",
        version,
      },
    ]),
    draft: false,
    headRefName: "release-please--branches--main--components--marbles",
    labels: ["autorelease: pending"],
    title: PullRequestTitle.ofComponentTargetBranchVersion(
      "marbles",
      "main",
      version
    ),
    updates: [
      {
        createIfMissing: false,
        path: ".release-please-manifest.json",
        updater: { updateContent: () => '{\n  "apps/marbles": "0.0.1"\n}\n' },
      },
    ],
    version,
  };
  const existing: PullRequest = {
    baseBranchName: "main",
    body: proposal.body.toString(),
    files: [],
    headBranchName: proposal.headRefName,
    labels: proposal.labels,
    number: 3,
    title: proposal.title.toString(),
  };
  const iterator = vi
    .spyOn(github, "pullRequestIterator")
    .mockImplementation(async function* (_branch, state) {
      if (state === "OPEN") {
        yield existing;
      }
    });
  const update = vi
    .spyOn(github, "updatePullRequest")
    .mockResolvedValue(existing);
  try {
    const manifest = await Manifest.fromManifest(github, "main");
    const build = vi
      .spyOn(manifest, "buildPullRequests")
      .mockResolvedValue([proposal]);
    try {
      expect(
        (await manifest.createPullRequests()).map(
          (pullRequest) => pullRequest?.number
        )
      ).toEqual([3]);
      expect(update).toHaveBeenCalledWith(
        3,
        proposal,
        "main",
        expect.anything()
      );
    } finally {
      build.mockRestore();
    }
  } finally {
    reader.mockRestore();
    iterator.mockRestore();
    update.mockRestore();
  }
});

test.each(["marbles", "spyglass"])(
  "%s alpha releases begin at 0.0.1 and breaking commits stay on 0.0.x",
  async (component) => {
    const github = await GitHub.create({
      defaultBranch: "main",
      owner: "test",
      repo: "test",
    });
    const reader = vi
      .spyOn(github, "getFileContentsOnBranch")
      .mockImplementation(async (path) => {
        const parsedContent = readFileSync(join(ROOT, path), "utf8");
        return {
          content: Buffer.from(parsedContent).toString("base64"),
          mode: "100644",
          parsedContent,
          sha: "a".repeat(40),
        };
      });
    try {
      const manifest = await Manifest.fromManifest(github, "main");
      const configuration = manifest.repositoryConfig[`apps/${component}`];
      if (!configuration) {
        throw new Error(`Missing ${component} release configuration`);
      }
      const strategy = await buildStrategy({
        ...configuration,
        github,
        path: `apps/${component}`,
        targetBranch: "main",
      });
      const commits = parseConventionalCommits([
        {
          message: `feat(${component})!: replace the API\n\nBREAKING CHANGE: migrate the API`,
          sha: "b".repeat(40),
        },
      ]);
      expect(
        (await strategy.buildReleasePullRequest(commits))?.version?.toString()
      ).toBe("0.0.1");
      const next = await strategy.buildReleasePullRequest(commits, {
        notes: "alpha",
        sha: "c".repeat(40),
        tag: new TagName(Version.parse("0.0.1"), component),
      });
      expect(next?.version?.toString()).toBe("0.0.2");
      expect(next?.body.toString()).toContain("BREAKING CHANGES");
    } finally {
      reader.mockRestore();
    }
  }
);

test("the extension's first release is 0.0.1 and later releases bump the patch as full releases", async () => {
  const github = await GitHub.create({
    defaultBranch: "main",
    owner: "test",
    repo: "test",
  });
  const reader = vi
    .spyOn(github, "getFileContentsOnBranch")
    .mockImplementation(async (path) => {
      const parsedContent = readFileSync(join(ROOT, path), "utf8");
      return {
        content: Buffer.from(parsedContent).toString("base64"),
        mode: "100644",
        parsedContent,
        sha: "a".repeat(40),
      };
    });
  try {
    const manifest = await Manifest.fromManifest(github, "main");
    const configuration = manifest.repositoryConfig["tooling/vscode-extension"];
    if (!configuration) {
      throw new Error("Missing extension release configuration");
    }
    expect(configuration.prerelease).toBeFalsy();
    const strategy = await buildStrategy({
      ...configuration,
      github,
      path: "tooling/vscode-extension",
      targetBranch: "main",
    });
    expect(await strategy.getComponent()).toBe("vscode-extension");
    const commits = parseConventionalCommits([
      {
        message: "feat(vscode)!: rename the extension",
        sha: "b".repeat(40),
      },
    ]);
    const first = await strategy.buildReleasePullRequest(commits);
    expect(first?.version?.toString()).toBe("0.0.1");
    expect(first?.updates.map(({ path }) => path)).toEqual(
      expect.arrayContaining([
        "tooling/vscode-extension/CHANGELOG.md",
        "tooling/vscode-extension/package.json",
      ])
    );
    const next = await strategy.buildReleasePullRequest(commits, {
      notes: "first",
      sha: "c".repeat(40),
      tag: new TagName(Version.parse("0.0.1"), "vscode-extension"),
    });
    expect(next?.version?.toString()).toBe("0.0.2");
  } finally {
    reader.mockRestore();
  }
});

test("release preparation rejects a private workspace or library group", async () => {
  const github = await GitHub.create({
    defaultBranch: "main",
    owner: "test",
    repo: "test",
  });
  const strategy = await buildStrategy({
    github,
    releaseType: "simple",
    targetBranch: "main",
  });
  const plugin = new WorkspacePlugin(github, "main", {}, ROOT);
  await expect(
    plugin.preconfigure({ "tooling/vscode-extension": strategy }, {}, {})
  ).resolves.toHaveProperty("tooling/vscode-extension");
  for (const path of ["apps/works", "packages", "packages/core"]) {
    await expect(
      plugin.preconfigure({ [path]: strategy }, {}, {})
    ).rejects.toThrow("must be a public app or library workspace");
  }
});
