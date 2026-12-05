import type {
  DatasetManifest,
  LensId,
  PackageReport,
  Rules,
} from "../web/data/wire-types";

export function formatPackageReport(
  report: PackageReport,
  format: "json" | "markdown" | "text"
): string {
  if (format === "json") {
    return `${JSON.stringify(report, null, 2)}\n`;
  }
  const modules = Array.isArray(report.modules) ? report.modules.length : 0;
  const header =
    format === "markdown"
      ? `# Target: ${report.target.name}`
      : `Target  ${report.target.name}`;
  const lines = [header];
  if (report.target.path) {
    lines.push(`Path    ${report.target.path}`);
  }
  lines.push(`Modules ${modules}`);
  return `${lines.join("\n")}\n`;
}

export function formatWorkspaceSummary(
  manifest: DatasetManifest,
  format: "json" | "markdown" | "text"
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

export function formatRulesCheck(
  rules: Rules,
  format: "json" | "markdown" | "text"
): string {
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
  format: "json" | "markdown" | "text"
): string {
  if (format === "json") {
    return `${JSON.stringify(value, null, 2)}\n`;
  }
  return `${id}\n${JSON.stringify(value, null, 2)}\n`;
}
