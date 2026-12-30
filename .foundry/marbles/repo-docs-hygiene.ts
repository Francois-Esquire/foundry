import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  agent,
  artifact,
  durable,
  feed,
  prompt,
  run,
  schedule,
  step,
  tasks,
  workflow,
} from "@foundry.sh/marbles";
import { z } from "zod";

const TAG = "docs-hygiene";
const MAX_README_LINES = 350;
const IGNORED_DIRS = new Set([
  ".agents",
  ".blume",
  ".cache",
  ".claude",
  ".foundry",
  ".git",
  ".turbo",
  ".worktrees",
  "dist",
  "fixtures",
  "node_modules",
  "target",
]);
const SKIP_TOP = new Set(["apps/documentation", "apps/website"]);
const ANCHOR_DOCS = [
  "README.md",
  "CONTRIBUTING.md",
  "AGENTS.md",
  "docs/CONTEXT-MAP.md",
  "apps/marbles/README.md",
  "apps/marbles/AGENTS.md",
  "apps/marbles/CONTEXT.md",
];
const FENCE_RE = /^\s*(?:`{3,}|~{3,})/;
const INLINE_CODE_RE = /`[^`]*`/g;
const LINK_RE = /!?\[[^\]]*\]\(([^)\s]+)|<img\b[^>]*\bsrc=["']([^"']+)["']/gi;
const BLUME_RE =
  /https:\/\/francois-esquire\.github\.io\/foundry\/([^\s)"#]+)/g;
const PERSONAL_PATH_RE = /(?:\/Users\/|\/home\/)([A-Za-z0-9._-]+)/g;
const EXTERNAL_TARGET_RE = /^(?:https?:|mailto:|data:|#)/i;
const TEMPLATE_TARGET_RE = /[<>]|\$\{/;
const SLASH_EDGE_RE = /^\/+|\/+$/g;
const MD_EXT_RE = /\.mdx?$/;
const BUN_TEST_RE = /\bbun\s+test\b/;
const NEVER_BUN_TEST_RE = /never\s+`?bun\s+test/i;
const BLUME_BADGE_RE = /docs-Blume/;
const PLACEHOLDER_USERS = new Set([
  "alice",
  "bob",
  "dev",
  "example",
  "me",
  "name",
  "runner",
  "user",
  "username",
  "you",
]);
const BLUME_GENERATED = new Set([
  ".well-known/agent-skills/index.json",
  "agent-readability.json",
  "llms-full.txt",
  "llms.txt",
  "skill.md",
]);

export const findingSchema = z.object({
  category: z.enum(["factual-drift", "sanitization", "broken-link", "bloat"]),
  claim: z.string(),
  evidence: z.string(),
  file: z.string(),
  line: z.number().int().positive().optional(),
  severity: z.enum(["high", "medium", "low"]),
  suggestion: z.string(),
});

export type HygieneFinding = z.infer<typeof findingSchema>;

const scanResultSchema = z.object({
  findings: z.array(findingSchema),
  fingerprint: z.string(),
  head: z.string(),
  recentDocs: z.array(z.string()),
  scannedCount: z.number().int().nonnegative(),
});

const auditOutputSchema = z.object({
  findings: z.array(findingSchema),
});

const reportSchema = z.object({
  findings: z.array(findingSchema),
  head: z.string(),
  newCount: z.number().int().nonnegative(),
  resolvedCount: z.number().int().nonnegative(),
  scannedCount: z.number().int().nonnegative(),
});

function fp(f: HygieneFinding): string {
  return createHash("sha256")
    .update(`${f.file}\0${f.category}\0${f.claim.toLowerCase().trim()}`)
    .digest("hex")
    .slice(0, 12);
}

function loadSyncLocked(root: string): Set<string> {
  const path = join(root, "apps/spyglass/src/web/islands/sync.json");
  const locked = new Set<string>();
  if (!existsSync(path)) {
    return locked;
  }
  const parsed = JSON.parse(readFileSync(path, "utf8")) as {
    files?: Record<string, unknown>;
  };
  for (const rel of Object.keys(parsed.files ?? {})) {
    locked.add(
      join("apps/spyglass/src/web/islands", rel).replaceAll("\\", "/")
    );
  }
  return locked;
}

function shouldVisitDir(rel: string): boolean {
  if (SKIP_TOP.has(rel)) {
    return false;
  }
  return !(
    (rel.startsWith("skills/") || rel.startsWith("plugins/")) &&
    rel.split("/").length > 2
  );
}

function shouldIncludeDoc(
  name: string,
  rel: string,
  locked: Set<string>
): boolean {
  if (!name.endsWith(".md") || name === "CHANGELOG.md" || locked.has(rel)) {
    return false;
  }
  return !(
    (rel.startsWith("skills/") || rel.startsWith("plugins/")) &&
    !rel.endsWith("README.md")
  );
}

function collectDocs(root: string, locked: Set<string>): string[] {
  const docs: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const full = join(dir, entry.name);
      const rel = relative(root, full).replaceAll("\\", "/");
      if (entry.isDirectory()) {
        if (shouldVisitDir(rel)) {
          walk(full);
        }
      } else if (shouldIncludeDoc(entry.name, rel, locked)) {
        docs.push(rel);
      }
    }
  };
  walk(root);
  return docs.sort();
}

function nonFencedLines(text: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  let inFence = false;
  for (const [index, raw] of text.split("\n").entries()) {
    if (FENCE_RE.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      out.push({ line: index + 1, text: raw });
    }
  }
  return out;
}

function blumeTargetExists(root: string, slug: string): boolean {
  const clean = slug.replace(SLASH_EDGE_RE, "").replace(MD_EXT_RE, "");
  if (clean === "" || BLUME_GENERATED.has(clean)) {
    return true;
  }
  const base = join(root, "apps/documentation");
  return [
    join(base, `${clean}.md`),
    join(base, `${clean}.mdx`),
    join(base, clean, "index.md"),
    join(base, clean, "index.mdx"),
    join(base, "public", clean),
  ].some(existsSync);
}

function scanLinksOnLine(
  root: string,
  full: string,
  rel: string,
  line: number,
  raw: string,
  findings: HygieneFinding[]
) {
  const cleanLine = raw.replace(INLINE_CODE_RE, "");
  for (const m of cleanLine.matchAll(LINK_RE)) {
    const target = (m[1] ?? m[2] ?? "").split("#")[0]?.split("?")[0] ?? "";
    if (
      !target ||
      EXTERNAL_TARGET_RE.test(target) ||
      TEMPLATE_TARGET_RE.test(target)
    ) {
      continue;
    }
    if (!existsSync(resolve(dirname(full), target))) {
      findings.push({
        category: "broken-link",
        claim: `Broken local reference "${target}"`,
        evidence: `${rel}:${line} points to missing path`,
        file: rel,
        line,
        severity: "high",
        suggestion: `Fix or remove "${target}".`,
      });
    }
  }
  for (const m of cleanLine.matchAll(BLUME_RE)) {
    const slug = m[1] ?? "";
    if (!blumeTargetExists(root, slug)) {
      findings.push({
        category: "broken-link",
        claim: `Broken docs URL "${slug}"`,
        evidence: `${rel}:${line} has no matching page under apps/documentation/`,
        file: rel,
        line,
        severity: "high",
        suggestion: `Update or remove the docs link to "${slug}".`,
      });
    }
  }
}

function scanHygieneOnLine(
  rel: string,
  line: number,
  raw: string,
  findings: HygieneFinding[]
) {
  for (const m of raw.matchAll(PERSONAL_PATH_RE)) {
    const user = (m[1] ?? "").toLowerCase();
    if (!PLACEHOLDER_USERS.has(user)) {
      findings.push({
        category: "sanitization",
        claim: `Personal machine path "${m[0]}"`,
        evidence: `${rel}:${line} leaks a local filesystem path`,
        file: rel,
        line,
        severity: "high",
        suggestion: "Replace with a generic or repo-relative path.",
      });
    }
  }
  if (
    BUN_TEST_RE.test(raw) &&
    rel !== "AGENTS.md" &&
    !NEVER_BUN_TEST_RE.test(raw)
  ) {
    findings.push({
      category: "factual-drift",
      claim: "References forbidden `bun test` command",
      evidence: `${rel}:${line} mentions \`bun test\` (repo uses Vitest)`,
      file: rel,
      line,
      severity: "medium",
      suggestion: "Replace with `bun run test` or `vitest run`.",
    });
  }
  if (BLUME_BADGE_RE.test(raw)) {
    findings.push({
      category: "sanitization",
      claim: "Contains uncurated `docs-Blume` static badge",
      evidence: `${rel}:${line}`,
      file: rel,
      line,
      severity: "low",
      suggestion: "Remove static docs badge and keep badges curated.",
    });
  }
}

function scanDocFile(root: string, rel: string, findings: HygieneFinding[]) {
  const full = join(root, rel);
  const text = readFileSync(full, "utf8");
  const lines = text.split("\n");
  if (rel.endsWith("README.md") && lines.length > MAX_README_LINES) {
    findings.push({
      category: "bloat",
      claim: `README is ${lines.length} lines (over ${MAX_README_LINES}-line budget)`,
      evidence: `${rel} has ${lines.length} lines`,
      file: rel,
      severity: "low",
      suggestion:
        "Consolidate duplicated or internal reference prose into shared docs and link to it.",
    });
  }
  for (const { line, text: raw } of nonFencedLines(text)) {
    scanLinksOnLine(root, full, rel, line, raw, findings);
    scanHygieneOnLine(rel, line, raw, findings);
  }
}

function scanPackageExports(root: string, findings: HygieneFinding[]) {
  const pkgRoot = join(root, "packages");
  const pkgDirs = readdirSync(pkgRoot, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() && existsSync(join(pkgRoot, d.name, "package.json"))
    )
    .map((d) => d.name)
    .sort();

  const contextMap = readFileSync(join(root, "docs/CONTEXT-MAP.md"), "utf8");
  for (const name of pkgDirs) {
    if (!contextMap.includes(`packages/${name}`)) {
      findings.push({
        category: "factual-drift",
        claim: `\`packages/${name}\` missing from docs/CONTEXT-MAP.md`,
        evidence: `Directory packages/${name} exists but is not listed`,
        file: "docs/CONTEXT-MAP.md",
        severity: "medium",
        suggestion: `Add packages/${name} under its ADR-0001 tier in docs/CONTEXT-MAP.md.`,
      });
    }
    const readmeRel = `packages/${name}/README.md`;
    const readmeFull = join(root, readmeRel);
    if (!existsSync(readmeFull)) {
      continue;
    }
    const pkg = JSON.parse(
      readFileSync(join(pkgRoot, name, "package.json"), "utf8")
    ) as { exports?: Record<string, unknown> };
    const readme = readFileSync(readmeFull, "utf8");
    for (const subpath of Object.keys(pkg.exports ?? {})) {
      if (
        subpath === "." ||
        subpath === "./package.json" ||
        subpath.endsWith(".css")
      ) {
        continue;
      }
      const short = subpath.slice(2);
      if (!(readme.includes(subpath) || readme.includes(`/${short}`))) {
        findings.push({
          category: "factual-drift",
          claim: `Export subpath "${subpath}" missing from ${readmeRel}`,
          evidence: `Declared in packages/${name}/package.json#exports`,
          file: readmeRel,
          severity: "medium",
          suggestion: `Document "${subpath}" in ${readmeRel}.`,
        });
      }
    }
  }
}

export const repoDocsReport = artifact({
  name: "repo-docs-hygiene",
  type: "application/json",
});

export const repoDocsAuditor = agent({
  name: "repo-docs-auditor",
  prompt: prompt`Audit repository documentation (excluding apps/website/ and apps/documentation/) for FACTUAL ACCURACY first, sanitization second, and de-bloating third. Never edit files and never suggest cosmetic rewrites. Every finding must cite concrete code, manifest, or workflow evidence.`,
});

export const scanRepoDocs = step("scan-repo-docs")
  .describe(
    "Deterministically scan repository docs for broken links, leaks, export drift, and bloat."
  )
  .config({ pool: "checks", profile: "read-only" })
  .do(async () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const locked = loadSyncLocked(root);
    const docs = collectDocs(root, locked);
    const findings: HygieneFinding[] = [];
    for (const rel of docs) {
      scanDocFile(root, rel, findings);
    }
    scanPackageExports(root, findings);

    const head = (
      await run.exec(["git", "-C", root, "rev-parse", "--short", "HEAD"])
    ).stdout.trim();
    const recentOut = (
      await run.exec(
        [
          "git",
          "-C",
          root,
          "log",
          "-n",
          "20",
          "--name-only",
          "--pretty=format:",
        ],
        {
          throwOnError: false,
        }
      )
    ).stdout;
    const docSet = new Set(docs);
    const recentDocs = [
      ...new Set(
        recentOut
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => docSet.has(l))
      ),
    ].slice(0, 15);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(findings.map(fp).sort()))
      .digest("hex")
      .slice(0, 12);

    return scanResultSchema.parse({
      findings,
      fingerprint,
      head,
      recentDocs,
      scannedCount: docs.length,
    });
  });

const auditRepoDocs = step("audit-repo-docs")
  .describe(
    "Read-only factual and de-bloat audit of anchor and recently changed repo docs."
  )
  .config({
    pool: "agents",
    profile: { maxSteps: 20, preset: "read-only" },
    timeout: "10m",
  })
  .do(async (scan: z.infer<typeof scanResultSchema>) => {
    const audited = await durable("audit-repo-docs", async () => {
      const reply = await repoDocsAuditor.generate(
        prompt`Inspect these anchor docs (${ANCHOR_DOCS.join(", ")}) and recently changed docs (${scan.recentDocs.join(", ") || "none"}) against package.json files, .github/workflows/ci.yml, and src/.
Deterministic scan (${scan.scannedCount} docs @ ${scan.head}) already found ${scan.findings.length} issue(s):
${JSON.stringify(scan.findings.slice(0, 40), null, 2)}

Report ONLY additional high-confidence factual drift, stale commands/exports, sanitization issues, or copy-pasted bloat you verify directly in code. Do not repeat deterministic findings unless refining them, and do not suggest stylistic rewrites.`,
        { output: auditOutputSchema, signal: AbortSignal.timeout(480_000) }
      );
      return reply.output.findings;
    }, [scan.head, scan.fingerprint]);

    const byKey = new Map<string, HygieneFinding>();
    for (const f of [...scan.findings, ...audited]) {
      if (!byKey.has(fp(f))) {
        byKey.set(fp(f), f);
      }
    }
    return {
      findings: [...byKey.values()],
      head: scan.head,
      scannedCount: scan.scannedCount,
    };
  });

const reportRepoDocsHygiene = step("report-repo-docs-hygiene")
  .describe(
    "Save versioned hygiene report, post feed summary on actionable drift, and upsert one task."
  )
  .config({ pool: "checks", profile: "read-only" })
  .do(
    async (result: {
      findings: HygieneFinding[];
      head: string;
      scannedCount: number;
    }) => {
      const latest = await repoDocsReport.latest();
      const prevText = latest
        ? await latest.text("repo-docs-hygiene.json")
        : undefined;
      const prevKeys = new Set<string>();
      if (prevText) {
        const parsed = reportSchema.safeParse(JSON.parse(prevText));
        if (parsed.success) {
          for (const f of parsed.data.findings) {
            prevKeys.add(fp(f));
          }
        }
      }
      const curKeys = new Set(result.findings.map(fp));
      const newFindings = result.findings.filter((f) => !prevKeys.has(fp(f)));
      const resolvedCount = [...prevKeys].filter((k) => !curKeys.has(k)).length;
      const report = reportSchema.parse({
        ...result,
        newCount: newFindings.length,
        resolvedCount,
      });

      const summary = [
        `# Repository Docs Hygiene (${report.head})`,
        "",
        `- Scanned: ${report.scannedCount} docs | Findings: ${report.findings.length} (${report.newCount} new, ${report.resolvedCount} resolved)`,
        "",
        ...report.findings.map(
          (f) =>
            `- **[${f.severity}/${f.category}]** \`${f.file}${f.line ? `:${f.line}` : ""}\` — ${f.claim}. *Fix:* ${f.suggestion}`
        ),
      ].join("\n");

      await artifact.write(repoDocsReport, {
        "repo-docs-hygiene.json": JSON.stringify(report, null, 2),
        "summary.md": summary,
      });

      const actionable = report.findings.filter((f) => f.severity !== "low");
      if (actionable.length > 0 || newFindings.length > 0) {
        await feed.post({
          artifact: repoDocsReport,
          caption: `${actionable.length} high/medium finding(s), ${newFindings.length} new (${resolvedCount} resolved).`,
          title: `Repo docs hygiene: ${report.findings.length} finding(s)`,
        });
      } else {
        feed.log(
          `Repo docs hygiene clean (${report.scannedCount} docs scanned, 0 high/medium).`
        );
      }

      const existing = await tasks.list({
        status: "open",
        tags: { all: [TAG] },
      });
      if (actionable.length > 0) {
        const title = `Repo docs hygiene: ${actionable.length} factual/sanitization finding(s)`;
        const [open] = existing.items;
        if (open) {
          await tasks.update(open.id, { description: summary, title });
        } else {
          await tasks.create({ description: summary, tags: [TAG], title });
        }
      } else {
        for (const open of existing.items) {
          await tasks.update(open.id, {
            description: summary,
            status: "completed",
            title: "Repo docs hygiene: all actionable findings resolved",
          });
        }
      }
      return report;
    }
  );

export const repoDocsHygiene = workflow("repo-docs-hygiene")
  .describe(
    "Weekly factual accuracy, sanitization, and de-bloat audit for repository documentation."
  )
  .next(scanRepoDocs)
  .next(auditRepoDocs)
  .next(reportRepoDocsHygiene);

export const repoDocsHygieneSchedule = schedule(repoDocsHygiene).every("7d");
