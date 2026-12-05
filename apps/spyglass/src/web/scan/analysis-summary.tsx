import type {
  BrowserScanSummary,
  RepositoryAcquisitionLimitation,
} from "./types";

const LIMITATIONS: Record<RepositoryAcquisitionLimitation, string> = {
  "dependencies-not-installed":
    "No dependency was installed, so types from packages outside the repository are unknown.",
  "history-not-fetched":
    "Git history was not fetched, so change, churn and co-change readings are absent.",
  "integrity-is-listing-consistency":
    "Each file matched GitHub's listing (size and Git blob SHA-1); GitHub's TLS is the only trust anchor.",
  "named-ref-resolved-by-github":
    "GitHub resolved the ref name; when a branch and a tag share it, GitHub chose.",
  "outside-scope-not-read":
    "Files outside the scope (such as a root lockfile or tsconfig) were not read.",
  "public-repositories-only": "Only public repositories, without credentials.",
};

const SHOWN = 8;

function Listed({ items, label }: { items: readonly string[]; label: string }) {
  if (items.length === 0) {
    return null;
  }
  const more = items.length - SHOWN;
  return (
    <li>
      {label}: {items.length}
      <ul className="spyglass-scan-paths">
        {items.slice(0, SHOWN).map((item) => (
          <li key={item}>
            <code>{item}</code>
          </li>
        ))}
        {more > 0 ? <li>and {more} more</li> : null}
      </ul>
    </li>
  );
}

export function AnalysisSummary({ summary }: { summary: BrowserScanSummary }) {
  const {
    acquisition,
    diagnostics,
    historyDetail,
    modules,
    packages,
    repository,
  } = summary;
  const slug = `${repository.owner}/${repository.repo}`;
  const commit = repository.resolvedCommit;
  const omitted = acquisition.omissions;
  return (
    <div className="spyglass-scan-summary">
      <dl className="spyglass-scan-facts">
        <dt>Repository</dt>
        <dd>
          <a
            href={`https://github.com/${slug}/tree/${commit}${repository.scope === null ? "" : `/${repository.scope.split("/").map(encodeURIComponent).join("/")}`}`}
            rel="noreferrer"
            target="_blank"
          >
            github.com/{slug}
          </a>
        </dd>
        <dt>Ref</dt>
        <dd>
          {repository.requestedRef ??
            `default branch (${repository.defaultBranch})`}
        </dd>
        <dt>Commit</dt>
        <dd>
          <code>{commit}</code>
        </dd>
        {repository.scope === null ? null : (
          <>
            <dt>Scope</dt>
            <dd>
              <code>{repository.scope}</code>
            </dd>
          </>
        )}
        <dt>Read</dt>
        <dd>
          {acquisition.read.files} files, {acquisition.read.bytes} bytes
        </dd>
        <dt>Analysed</dt>
        <dd>
          {packages} {packages === 1 ? "package" : "packages"}, {modules}{" "}
          {modules === 1 ? "module" : "modules"}
        </dd>
      </dl>
      <h3>Not read</h3>
      <ul>
        <li>{omitted.notAnalysisInput} files not selected for analysis</li>
        <Listed items={omitted.symlinks} label="Symbolic links, not followed" />
        <Listed items={omitted.submodules} label="Submodules, not fetched" />
        <Listed
          items={omitted.nodeModules}
          label="Committed node_modules files"
        />
        <Listed items={omitted.binary} label="Binary files" />
        <Listed items={omitted.notUtf8} label="Files that are not UTF-8" />
        <Listed
          items={omitted.tooLarge.map(({ path, size }) => `${path} (${size})`)}
          label={`Files over ${acquisition.limits.maxFileBytes} bytes`}
        />
      </ul>
      <h3>Limits of this scan</h3>
      <ul>
        {acquisition.limitations.map((limitation) => (
          <li key={limitation}>{LIMITATIONS[limitation]}</li>
        ))}
      </ul>
      <h3>Gaps in the readings</h3>
      <ul>
        <li>History unavailable: {historyDetail}</li>
        {diagnostics > 0 ? (
          <li>
            {diagnostics}{" "}
            {diagnostics === 1
              ? "diagnostic reported during analysis"
              : "diagnostics reported during analysis"}
          </li>
        ) : null}
      </ul>
    </div>
  );
}

export function gapLine(summary: BrowserScanSummary): string {
  const parts = ["no history", "dependencies not installed"];
  if (summary.diagnostics > 0) {
    parts.push(
      `${summary.diagnostics} ${summary.diagnostics === 1 ? "diagnostic" : "diagnostics"}`
    );
  }
  return parts.join(" · ");
}
