import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Commit, Strategy } from "release-please";
import type {
  CandidateReleasePullRequest,
  RepositoryConfig,
} from "release-please/build/src/manifest";
import { ManifestPlugin } from "release-please/build/src/plugin";
import { LinkedVersions } from "release-please/build/src/plugins/linked-versions";
import type { Release } from "release-please/build/src/release";
import type { Scm } from "release-please/build/src/scm";
import type { Update } from "release-please/build/src/update";
import { PackageJson } from "release-please/build/src/updaters/node/package-json";
import { bundledPaths, readReleaseCommits } from "./history";
import { libraryGroup } from "./library-group";
import { discoverWorkspaces } from "./release";

const PACKAGE_JSON_SUFFIX = "/package.json";
const REGEX_META = /[.*+?^${}()|[\]\\]/g;

function escapeRegex(value: string): string {
  return value.replace(REGEX_META, "\\$&");
}

function updateBunLockVersions(
  content: string,
  versions: ReadonlyMap<string, string>
): string {
  let updated = content;
  for (const [workspace, version] of versions) {
    const pattern = new RegExp(
      `("${escapeRegex(workspace)}": \\{\\n(?:[ \\t]*"[^"]+": [^{}\\n]*\\n)*?[ \\t]*"version": ")([^"]+)(")`,
      "m"
    );
    updated = updated.replace(pattern, `$1${version}$3`);
  }
  return updated;
}

function appendBunLockUpdate(
  root: string,
  path: string,
  pullRequest: CandidateReleasePullRequest["pullRequest"]
): void {
  if (!(pullRequest.version && existsSync(join(root, "bun.lock")))) {
    return;
  }
  const nextVersion = pullRequest.version.toString();
  const versions = new Map<string, string>();
  for (const update of pullRequest.updates) {
    if (update.path.endsWith(PACKAGE_JSON_SUFFIX)) {
      versions.set(
        update.path.slice(0, -PACKAGE_JSON_SUFFIX.length),
        nextVersion
      );
    }
  }
  if (versions.size === 0 && path !== ".") {
    versions.set(path, nextVersion);
  }
  if (versions.size > 0) {
    pullRequest.updates.push({
      createIfMissing: false,
      path: "bun.lock",
      updater: {
        updateContent: (content) =>
          content === undefined ? "" : updateBunLockVersions(content, versions),
      },
    });
  }
}

export class WorkspacePlugin extends ManifestPlugin {
  private readonly root: string;
  private readonly libraries: LinkedVersions;

  constructor(
    github: Scm,
    branch: string,
    config: RepositoryConfig,
    root: string
  ) {
    super(github, branch, config);
    this.root = root;
    this.libraries = new LinkedVersions(
      github,
      branch,
      config,
      "libraries",
      Object.entries(config).flatMap(([path, entry]) =>
        path.startsWith("packages/") && entry.component ? [entry.component] : []
      )
    );
  }

  override async preconfigure(
    strategies: Record<string, Strategy>,
    commits: Record<string, Commit[]>,
    releases: Record<string, Release>
  ): Promise<Record<string, Strategy>> {
    const workspaces = discoverWorkspaces(this.root);
    for (const path of Object.keys(strategies)) {
      const workspace = workspaces.find(({ directory }) => directory === path);
      const extension = path === "tooling/vscode-extension";
      const publicPackage =
        (path.startsWith("apps/") || path.startsWith("packages/")) &&
        workspace?.manifest.private !== true;
      if (!(workspace && (extension || publicPackage))) {
        throw new Error(
          `Release component ${path} must be a public app or library workspace, or the VS Code extension`
        );
      }
      let paths = [path];
      if (path.startsWith("packages/")) {
        paths = ["packages"];
      } else if (!extension) {
        paths = bundledPaths(path, workspaces);
      }
      commits[path] = readReleaseCommits(this.root, paths, releases[path]?.sha);
    }
    return this.libraries.preconfigure(strategies, commits, releases);
  }

  override async run(
    candidates: CandidateReleasePullRequest[]
  ): Promise<CandidateReleasePullRequest[]> {
    const libraryRelease = candidates.find(({ path }) =>
      path.startsWith("packages/")
    )?.pullRequest;
    if (libraryRelease?.version) {
      const group = libraryGroup(discoverWorkspaces(this.root));
      for (const workspace of group.packages.filter(
        ({ manifest }) => manifest.private === true
      )) {
        libraryRelease.updates.push({
          createIfMissing: false,
          path: `${workspace.directory}/package.json`,
          updater: new PackageJson({ version: libraryRelease.version }),
        });
      }
    }
    const releases = await this.libraries.run(candidates);
    const marblesCandidate = releases.find(
      ({ path, pullRequest }) =>
        path === "apps/marbles" && pullRequest.version !== undefined
    );
    if (marblesCandidate?.pullRequest.version) {
      const updates = generateMarblesReleaseMigrationUpdates(
        this.root,
        marblesCandidate.pullRequest.version.toString()
      );
      marblesCandidate.pullRequest.updates.push(...updates);
    }
    for (const { path, pullRequest } of releases) {
      const manifest = pullRequest.updates.find(
        (update) => update.path === ".release-please-manifest.json"
      );
      if (manifest) {
        const { updater } = manifest;
        manifest.updater = {
          updateContent: (content) =>
            `${JSON.stringify(JSON.parse(updater.updateContent(content)), null, 2)}\n`,
        };
      }
      appendBunLockUpdate(this.root, path, pullRequest);
    }
    return releases;
  }
}

const MARBLES_MIGRATIONS_PREFIX = "apps/marbles/src/database/migrations";
const JOURNAL_REL_PATH = "meta/_journal.json";

function generateMarblesReleaseMigrationUpdates(
  root: string,
  version: string
): Update[] {
  const marblesDir = join(root, "apps/marbles");
  const script = join(marblesDir, "drizzle.generate.ts");
  const journal = join(root, MARBLES_MIGRATIONS_PREFIX, JOURNAL_REL_PATH);
  if (!(existsSync(script) && existsSync(journal))) {
    return [];
  }
  const result = spawnSync("bun", [script, "--release", version, "--json"], {
    cwd: marblesDir,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(
      `Failed to generate Marbles release migration for ${version}: ${result.stdout}${result.stderr}`
    );
  }
  const output = result.stdout.trim();
  const files = (output ? JSON.parse(output) : {}) as Record<string, string>;
  return Object.entries(files).map(([relPath, content]) => ({
    createIfMissing: relPath !== JOURNAL_REL_PATH,
    path: `${MARBLES_MIGRATIONS_PREFIX}/${relPath}`,
    updater: {
      updateContent: () => content,
    },
  }));
}
