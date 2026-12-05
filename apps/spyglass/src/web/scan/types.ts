export const GITHUB_OWNER =
  /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export const GITHUB_REPO = /^(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;

export const GIT_SHA = /^[0-9a-f]{40}$/;

export interface GitHubRepositorySource {
  defaultBranch: string;
  host: "github.com";
  owner: string;
  refKind: "commit-sha" | "default-branch" | "named";
  repo: string;
  requestedRef: string | null;
  resolvedCommit: string;
  scope: string | null;
}

export interface RepositoryAcquisitionOmissions {
  binary: string[];
  nodeModules: string[];
  notAnalysisInput: number;
  notUtf8: string[];
  submodules: string[];
  symlinks: string[];
  tooLarge: { path: string; size: number }[];
}

export interface RepositoryAcquisitionLimits {
  concurrency: number;
  maxFileBytes: number;
  maxFiles: number;
  maxTotalBytes: number;
  maxTreeEntries: number;
}

export type RepositoryAcquisitionLimitation =
  | "history-not-fetched"
  | "integrity-is-listing-consistency"
  | "dependencies-not-installed"
  | "public-repositories-only"
  | "outside-scope-not-read"
  | "named-ref-resolved-by-github";

export interface RepositoryAcquisition {
  integrity: "git-blob-sha1-matches-listing";
  limitations: RepositoryAcquisitionLimitation[];
  limits: RepositoryAcquisitionLimits;
  omissions: RepositoryAcquisitionOmissions;
  origins: ["https://api.github.com", "https://raw.githubusercontent.com"];
  read: { bytes: number; files: number };
}

export interface BrowserScanSummary {
  acquisition: RepositoryAcquisition;
  diagnostics: number;
  historyDetail: string;
  modules: number;
  packages: number;
  repository: GitHubRepositorySource;
  root: string;
}

export function githubRepositoryRoot(
  owner: string,
  repo: string,
  scope: string | null
): string {
  return `/github/${owner}/${repo}${scope === null ? "" : `/${scope}`}`;
}

export function refKindOf(
  requestedRef: string | null
): GitHubRepositorySource["refKind"] {
  if (requestedRef === null) {
    return "default-branch";
  }
  return GIT_SHA.test(requestedRef.toLowerCase()) ? "commit-sha" : "named";
}
