import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { GitHub, Manifest } from "release-please";
import { configureLibraryGroup } from "./library-group";
import { discoverWorkspaces } from "./release";
import { createRetryFetch } from "./retry-fetch";
import { WorkspacePlugin } from "./workspace-plugin";

const root = resolve(import.meta.dirname, "../../..");
const [owner, repo] = (process.env.GITHUB_REPOSITORY ?? "").split("/");
const token = process.env.GH_TOKEN;
if (!(owner && repo && token)) {
  throw new Error("GITHUB_REPOSITORY and GH_TOKEN are required");
}
const github = await GitHub.create({
  fetch: createRetryFetch(),
  owner,
  repo,
  token,
});
const manifest = await Manifest.fromManifest(github, "main");
configureLibraryGroup(manifest, discoverWorkspaces(root));
manifest.plugins.push(
  new WorkspacePlugin(github, "main", manifest.repositoryConfig, root)
);

function assertCurrentCheckout(): void {
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const main = execFileSync(
    "gh",
    ["api", `repos/${owner}/${repo}/commits/main`, "--jq", ".sha"],
    { encoding: "utf8" }
  ).trim();
  if (head !== main) {
    throw new Error(
      "main moved after checkout; rerun release preparation on its current commit"
    );
  }
}

const pullRequestsOnly = process.argv.includes("--pull-requests-only");
assertCurrentCheckout();
if (process.argv.includes("--dry-run")) {
  const proposals = await manifest.buildPullRequests();
  process.stdout.write(
    `${JSON.stringify(
      proposals.map((proposal) => ({
        body: proposal.body.toString(),
        files: proposal.updates.map((update) => update.path),
        title: proposal.title.toString(),
        version: proposal.version?.toString(),
      })),
      null,
      2
    )}\n`
  );
} else {
  const releases = pullRequestsOnly ? [] : await manifest.createReleases();
  if (process.env.GITHUB_OUTPUT) {
    const groups = new Map<string, string>();
    const extensions: { version: string }[] = [];
    for (const release of releases) {
      if (release?.path === "tooling/vscode-extension") {
        extensions.push({ version: release.version.toString() });
      } else if (release) {
        groups.set(
          release.path.startsWith("packages/")
            ? "libraries"
            : release.path.slice("apps/".length),
          release.version.toString()
        );
      }
    }
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `assets=${JSON.stringify([...groups].map(([pkg, version]) => ({ package: pkg, version })))}\nextensions=${JSON.stringify(extensions)}\n`
    );
  }
  assertCurrentCheckout();
  const proposals = await manifest.createPullRequests();
  if (process.env.GITHUB_STEP_SUMMARY) {
    const summary = pullRequestsOnly
      ? `Refreshed ${proposals.filter(Boolean).length} release PR(s) from main without cutting GitHub releases.\n`
      : `Prepared ${proposals.filter(Boolean).length} release PR(s); created ${releases.filter(Boolean).length} GitHub release(s).\n\nVerified release assets automatically start Publish Package, and an attached extension VSIX starts Publish VS Code Extension. Approve the npm or marketplace environment deployment to publish.\n`;
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
}
