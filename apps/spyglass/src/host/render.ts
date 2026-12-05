import type {
  DatasetManifest,
  LensId,
  PackageReport,
  Rules,
} from "../web/data/wire-types";

export type OutputFormat = "json" | "markdown" | "text";

export function formatPackageReport(
  report: PackageReport,
  format: OutputFormat,
  moduleCount: number
): string {
  if (format === "json") {
    return `${JSON.stringify(report, null, 2)}\n`;
  }
  const targetLabel = report.target.name ?? report.target.path;
  const header =
    format === "markdown"
      ? `# Target: ${targetLabel}`
      : `Target  ${targetLabel}`;
  const lines = [header];
  if (report.target.path !== "") {
    lines.push(`Path    ${report.target.path}`);
  }
  lines.push(`Modules ${moduleCount}`);
  return `${lines.join("\n")}\n`;
}

export function formatWorkspaceSummary(
  manifest: DatasetManifest,
  format: OutputFormat
): string {
  if (format === "json") {
    return `${JSON.stringify(manifest, null, 2)}\n`;
  }
  const complete = manifest.packages.filter((p) => p.status === "complete");
  const failed = manifest.packages.filter((p) => p.status === "failed");
  const lines = [
    format === "markdown"
      ? `# Workspace: ${manifest.workspace.name ?? manifest.workspace.root}`
      : `Workspace  ${manifest.workspace.name ?? manifest.workspace.root}`,
    `Coverage   ${manifest.coverage}`,
    `Packages   ${complete.length} complete${failed.length > 0 ? `, ${failed.length} failed` : ""}`,
    `Modules    ${manifest.counts.modules}`,
    `Concepts   ${manifest.counts.concepts}`,
  ];
  for (const pkg of complete) {
    lines.push(`  - ${pkg.id} (${pkg.path}, ${pkg.modules.count} modules)`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatRulesCheck(rules: Rules, format: OutputFormat): string {
  if (format === "json") {
    return `${JSON.stringify(rules, null, 2)}\n`;
  }
  const lines: string[] = [];
  if (rules.violations.length === 0 && rules.missing.length === 0) {
    lines.push(
      `Check clean (${rules.rules.length} ${rules.rules.length === 1 ? "rule" : "rules"}).`
    );
  } else {
    if (rules.violations.length > 0) {
      lines.push(
        `Violations (${rules.violations.length}):`,
        ...rules.violations.map(
          (v) => `  - [${v.package}] ${v.place}: ${v.opportunity}`
        )
      );
    }
    if (rules.missing.length > 0) {
      lines.push(
        `Incomplete (${rules.missing.length}):`,
        ...rules.missing.map(
          (m) => `  - [${m.package}] rule #${m.rule} could not be evaluated`
        )
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

export function formatLensOutput(
  id: LensId,
  value: unknown,
  format: OutputFormat
): string {
  const json = JSON.stringify(value, null, 2);
  if (format === "json") {
    return `${json}\n`;
  }
  if (format === "markdown") {
    return `# ${id}\n\n\`\`\`json\n${json}\n\`\`\`\n`;
  }
  return `${id}\n${json}\n`;
}
