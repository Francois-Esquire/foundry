import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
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
import { createRetryFetch } from "../retry-fetch";
import { WorkspacePlugin } from "../workspace-plugin";

const ROOT = resolve(import.meta.dirname, "../../../..");
const ROBOT_PHRASE = /beep|boop/i;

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

test("retry fetch recovers from transient GitHub 5xx and network errors on read requests only", async () => {
  const delays: number[] = [];
  const sleep = async (ms: number): Promise<void> => {
    delays.push(ms);
  };

  let attempts = 0;
  const retrying = createRetryFetch({
    baseDelayMs: 100,
    baseFetch: (async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response("Server Error", { status: 502 });
      }
      if (attempts === 2) {
        throw new TypeError("socket hang up");
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch,
    maxRetries: 3,
    sleep,
  });

  const ok = await retrying("https://api.github.com/repos/o/r/commits/abc");
  expect(ok.status).toBe(200);
  expect(attempts).toBe(3);
  expect(delays).toEqual([100, 200]);

  let graphqlAttempts = 0;
  const graphqlFetch = createRetryFetch({
    baseDelayMs: 50,
    baseFetch: (async () => {
      graphqlAttempts += 1;
      return graphqlAttempts === 1
        ? new Response("Bad Gateway", { status: 502 })
        : new Response("{}", { status: 200 });
    }) as unknown as typeof fetch,
    maxRetries: 2,
    sleep,
  });
  const graphqlOk = await graphqlFetch("https://api.github.com/graphql", {
    body: JSON.stringify({ query: "query { viewer { login } }" }),
    method: "POST",
  });
  expect(graphqlOk.status).toBe(200);
  expect(graphqlAttempts).toBe(2);

  let nonRetryableCalls = 0;
  const passthrough = createRetryFetch({
    baseDelayMs: 50,
    baseFetch: (async (_input: unknown, init?: RequestInit) => {
      nonRetryableCalls += 1;
      return init?.method === "POST"
        ? new Response("Bad Gateway", { status: 502 })
        : new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch,
    maxRetries: 3,
    sleep,
  });
  expect(
    (
      await passthrough("https://api.github.com/repos/o/r/releases", {
        body: "{}",
        method: "POST",
      })
    ).status
  ).toBe(502);
  expect(
    (
      await passthrough("https://api.github.com/graphql", {
        body: JSON.stringify({ query: "mutation { createIssue { id } }" }),
        method: "POST",
      })
    ).status
  ).toBe(502);
  expect(
    (await passthrough("https://api.github.com/repos/o/r/missing")).status
  ).toBe(404);
  expect(nonRetryableCalls).toBe(3);

  let exhaustedCalls = 0;
  const exhausted = createRetryFetch({
    baseDelayMs: 10,
    baseFetch: (async () => {
      exhaustedCalls += 1;
      return new Response("Gateway Timeout", { status: 504 });
    }) as unknown as typeof fetch,
    maxRetries: 2,
    sleep,
  });
  expect(
    (await exhausted("https://api.github.com/repos/o/r/commits/abc")).status
  ).toBe(504);
  expect(exhaustedCalls).toBe(3);
});

test("release PR config replaces default beep-boop copy with Front Range header and refresh instructions", () => {
  const config = JSON.parse(
    readFileSync(join(ROOT, "release-please-config.json"), "utf8")
  ) as {
    readonly "pull-request-footer"?: string;
    readonly "pull-request-header"?: string;
  };
  const body = new PullRequestBody(
    [
      {
        component: "marbles",
        notes: "## 0.0.6 (2026-12-14)\n\n### Bug Fixes\n\n* Respect .gitignore",
        version: Version.parse("0.0.6"),
      },
    ],
    {
      footer: config["pull-request-footer"],
      header: config["pull-request-header"],
    }
  ).toString();

  expect(body).not.toMatch(ROBOT_PHRASE);
  expect(body).toContain("Front Range");
  expect(body).toContain("- [ ] Refresh this release PR from `main`");
  expect(body).toContain("/refresh");
  expect(body).toContain("gh workflow run release.yml --ref main");
  expect(body).toContain("### Shipping checklist");
});

test("WorkspacePlugin updates released workspace versions in bun.lock while preserving JSONC", async () => {
  const github = await GitHub.create({
    defaultBranch: "main",
    owner: "test",
    repo: "test",
  });
  const config = JSON.parse(
    readFileSync(join(ROOT, "release-please-config.json"), "utf8")
  ).packages;
  const plugin = new WorkspacePlugin(github, "main", config, ROOT);
  const version = Version.parse("0.0.99");
  const candidate = {
    config: config["apps/spyglass"],
    path: "apps/spyglass",
    pullRequest: {
      body: new PullRequestBody([]),
      draft: false,
      headRefName: "release-please--branches--main--components--spyglass",
      labels: [],
      title: PullRequestTitle.ofComponentTargetBranchVersion(
        "spyglass",
        "main",
        version
      ),
      updates: [
        {
          createIfMissing: false,
          path: "apps/spyglass/package.json",
          updater: { updateContent: (content: string) => content },
        },
      ],
      version,
    },
  };

  const [release] = await plugin.run([candidate]);
  const lockUpdate = release?.pullRequest.updates.find(
    (update) => update.path === "bun.lock"
  );
  expect(lockUpdate).toBeDefined();
  expect(lockUpdate?.createIfMissing).toBe(false);

  const sampleLock = [
    "{",
    '  "lockfileVersion": 3,',
    '  "workspaces": {',
    '    "apps/marbles": {',
    '      "name": "@foundry.sh/marbles",',
    '      "version": "0.0.6",',
    "    },",
    '    "apps/spyglass": {',
    '      "name": "@foundry.sh/spyglass",',
    '      "version": "0.0.4",',
    "    },",
    "  },",
    "}",
    "",
  ].join("\n");

  const updated = lockUpdate?.updater.updateContent(sampleLock);
  expect(updated).toContain('"version": "0.0.99",');
  expect(updated).toContain('"version": "0.0.6",');
  expect(updated).toBe(sampleLock.replace('"0.0.4"', '"0.0.99"'));
});

test("WorkspacePlugin attaches incremental Marbles migrations only when the schema changed", async () => {
  const github = await GitHub.create({
    defaultBranch: "main",
    owner: "test",
    repo: "test",
  });
  const version = Version.parse("0.0.7");
  const candidateFor = () => ({
    config: { releaseType: "node" as const },
    path: "apps/marbles",
    pullRequest: {
      body: new PullRequestBody([
        { component: "marbles", notes: "## 0.0.7", version },
      ]),
      draft: false,
      headRefName: "release-please--branches--main--components--marbles",
      labels: ["autorelease: pending"],
      title: PullRequestTitle.ofComponentTargetBranchVersion(
        "marbles",
        "main",
        version
      ),
      updates: [],
      version,
    },
  });

  const tempRoot = mkdtempSync(join(tmpdir(), "release-marbles-migrations-"));
  try {
    const tempMarbles = join(tempRoot, "apps/marbles");
    mkdirSync(join(tempMarbles, "src/database"), { recursive: true });
    symlinkSync(join(ROOT, "node_modules"), join(tempRoot, "node_modules"));
    cpSync(
      join(ROOT, "apps/marbles/drizzle.generate.ts"),
      join(tempMarbles, "drizzle.generate.ts")
    );
    cpSync(
      join(ROOT, "apps/marbles/src/database/migrations"),
      join(tempMarbles, "src/database/migrations"),
      {
        filter: (src) => !src.endsWith("bundled.ts"),
        recursive: true,
      }
    );
    writeFileSync(
      join(tempMarbles, "src/database/schema.ts"),
      `export * from ${JSON.stringify(join(ROOT, "apps/marbles/src/database/schema.ts"))};
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
export const marblesReleaseProbe = sqliteTable("marbles_release_probe", {
  id: text("id").primaryKey(),
});
`
    );

    const beforeJournal = JSON.parse(
      readFileSync(
        join(tempMarbles, "src/database/migrations/meta/_journal.json"),
        "utf8"
      )
    ) as { entries: unknown[] };
    const nextPrefix = String(beforeJournal.entries.length).padStart(4, "0");
    const expectedSqlPath = `apps/marbles/src/database/migrations/${nextPrefix}_v0_0_7.sql`;
    const expectedSnapshotPath = `apps/marbles/src/database/migrations/meta/${nextPrefix}_snapshot.json`;

    const changedPlugin = new WorkspacePlugin(github, "main", {}, tempRoot);
    const [changed] = await changedPlugin.run([candidateFor()]);
    const updates = changed?.pullRequest.updates ?? [];
    const byPath = new Map(updates.map((u) => [u.path, u]));
    expect([...byPath.keys()].sort()).toEqual([
      expectedSqlPath,
      expectedSnapshotPath,
      "apps/marbles/src/database/migrations/meta/_journal.json",
    ]);
    expect(byPath.get(expectedSqlPath)?.createIfMissing).toBe(true);
    expect(byPath.get(expectedSnapshotPath)?.createIfMissing).toBe(true);
    expect(
      byPath.get("apps/marbles/src/database/migrations/meta/_journal.json")
        ?.createIfMissing
    ).toBe(false);
    const sqlContent = byPath
      .get(expectedSqlPath)
      ?.updater.updateContent(undefined);
    expect(sqlContent).toContain("marbles_release_probe");
    expect(sqlContent).not.toContain("CREATE TABLE `marbles_workspaces`");

    // Apply the generated migration files so schema matches committed migrations -> subsequent run attaches nothing.
    for (const [relPath, update] of byPath) {
      writeFileSync(join(tempRoot, relPath), update.updater.updateContent(""));
    }
    const [unchanged] = await changedPlugin.run([candidateFor()]);
    expect(
      unchanged?.pullRequest.updates.filter(({ path }) =>
        path.startsWith("apps/marbles/src/database/migrations/")
      )
    ).toEqual([]);
  } finally {
    rmSync(tempRoot, { force: true, recursive: true });
  }
}, 60_000);
