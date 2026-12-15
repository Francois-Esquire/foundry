import {
  artifact,
  feed,
  observe,
  run,
  schedule,
  type Task,
  type TaskStatus,
  type TaskUpdatePatch,
  tasks,
  workflow,
} from "@foundry.sh/marbles";
import { dependencyHygiene } from "./dependency-hygiene";
import { packageAudit } from "./package-audit";
import { prStack } from "./pr-triage";
import { repoHealth } from "./repo-health";
import { worktreeHygiene } from "./worktree-hygiene";

const INTAKE_LABEL = "marbles:auto";
const TRUSTED_ASSOCIATIONS = new Set(["COLLABORATOR", "MEMBER", "OWNER"]);
const SAFE_SCOPE_PATH = /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/;
const LEADING_DOT_SLASH = /^\.\//;
const HTML_COMMENTS = /<!--[\s\S]*?-->/g;
const SCOPE_LINE = /^scope:\s*([^\s]+)\s*$/im;
const MAX_TITLE_CHARS = 160;
const MAX_BODY_CHARS = 2000;

type IntakeRoute =
  | "dependency-hygiene"
  | "package-audit"
  | "pr-stack"
  | "repo-health"
  | "worktree-hygiene";

type IntakeStage =
  | "cancelled"
  | "done"
  | "failed"
  | "queued"
  | "rejected"
  | "retry"
  | "review"
  | "running";

const ALLOWED_ROUTES: ReadonlySet<string> = new Set<IntakeRoute>([
  "dependency-hygiene",
  "package-audit",
  "pr-stack",
  "repo-health",
  "worktree-hygiene",
]);

const REVIEW_ROUTES: ReadonlySet<string> = new Set<IntakeRoute>([
  "dependency-hygiene",
  "package-audit",
  "pr-stack",
]);

interface GitHubRestIssue {
  readonly author_association?: string;
  readonly body?: string | null;
  readonly html_url: string;
  readonly labels?: readonly { readonly name?: string }[];
  readonly number: number;
  readonly pull_request?: unknown;
  readonly title: string;
  readonly user?: { readonly login?: string } | null;
}

function stripControlChars(input: string): string {
  let result = "";
  for (const char of input) {
    const code = char.codePointAt(0) ?? 0;
    const isWhitespace = code === 9 || code === 10 || code === 13;
    if ((code >= 32 || isWhitespace) && code !== 127) {
      result += char;
    }
  }
  return result;
}

function sanitizeText(raw: string, maxLength: number): string {
  return stripControlChars(raw.replace(HTML_COMMENTS, ""))
    .trim()
    .slice(0, maxLength);
}

function sanitizeScope(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const cleaned = raw.trim().replace(LEADING_DOT_SLASH, "");
  if (
    !SAFE_SCOPE_PATH.test(cleaned) ||
    cleaned.split("/").some((segment) => segment === "..")
  ) {
    return undefined;
  }
  return cleaned;
}

function routeFromLabels(
  labels: readonly { readonly name?: string }[] | undefined
): IntakeRoute | undefined {
  for (const label of labels ?? []) {
    const name = label.name?.trim().toLowerCase();
    if (!name?.startsWith("route:")) {
      continue;
    }
    const candidate = name.slice("route:".length);
    if (ALLOWED_ROUTES.has(candidate)) {
      return candidate as IntakeRoute;
    }
  }
  return undefined;
}

function stageOf(task: Task | null): IntakeStage | undefined {
  const tag = task?.tags.find((entry) => entry.startsWith("stage:"));
  return tag ? (tag.slice("stage:".length) as IntakeStage) : undefined;
}

async function promote(
  task: Task,
  nextStage: IntakeStage,
  options: {
    readonly metadata?: TaskUpdatePatch["metadata"];
    readonly status?: TaskStatus;
  } = {}
): Promise<void> {
  const tags = [
    ...task.tags.filter((tag) => !tag.startsWith("stage:")),
    `stage:${nextStage}`,
  ];
  await tasks.update(task.id, {
    ...(options.metadata === undefined
      ? {}
      : { metadata: { ...task.metadata, ...options.metadata } }),
    ...(options.status === undefined ? {} : { status: options.status }),
    tags,
  });
}

async function settleTaskForRun(
  task: Task,
  status: string,
  error?: string
): Promise<void> {
  if (status === "complete") {
    const route =
      typeof task.metadata.route === "string" ? task.metadata.route : "";
    const nextStage: IntakeStage = REVIEW_ROUTES.has(route) ? "review" : "done";
    await promote(task, nextStage, {
      ...(nextStage === "done" ? { status: "completed" } : {}),
    });
    return;
  }
  if (status === "cancelled") {
    await promote(task, "cancelled", { status: "cancelled" });
    return;
  }
  if (status === "failed") {
    await promote(task, "failed", {
      metadata: { lastError: error ?? "workflow run failed" },
      status: "open",
    });
  }
}

async function dispatchRoute(
  route: IntakeRoute,
  task: Task
): Promise<string | null> {
  const key = `intake:${task.id}:${String(task.metadata.attempt ?? 1)}`;
  switch (route) {
    case "repo-health":
      return (await repoHealth.enqueue({}, { key })).id;
    case "dependency-hygiene":
      return (await dependencyHygiene.enqueue({}, { key })).id;
    case "worktree-hygiene":
      return (await worktreeHygiene.enqueue({ prune: false }, { key })).id;
    case "pr-stack":
      return (await prStack.enqueue({ createTasks: false }, { key })).id;
    case "package-audit": {
      const scope = sanitizeScope(task.metadata.scope);
      if (!scope) {
        return null;
      }
      return (
        await packageAudit.enqueue({ createTasks: false, scope }, { key })
      ).id;
    }
    default:
      return null;
  }
}

export const githubIssueIntake = workflow("github-issue-intake")
  .describe(
    "Poll open GitHub issues labeled marbles:auto from trusted maintainers, sanitize inputs, and queue deduped intake tasks."
  )
  .config({ pool: "checks" })
  .do(async () => {
    const listed = await run.exec(
      [
        "gh",
        "api",
        "--paginate",
        "--slurp",
        `repos/{owner}/{repo}/issues?labels=${encodeURIComponent(INTAKE_LABEL)}&state=open&per_page=100`,
      ],
      { throwOnError: false }
    );
    if (listed.exitCode !== 0) {
      throw new Error(
        `Failed to query GitHub issues: ${listed.stderr.trim() || listed.stdout.trim()}`
      );
    }

    const pages = JSON.parse(listed.stdout) as GitHubRestIssue[][];
    const issues = pages
      .flat()
      .filter((item) => item.pull_request === undefined);
    const created: number[] = [];
    const skipped: { readonly issue: number; readonly reason: string }[] = [];

    for (const issue of issues) {
      const association = issue.author_association ?? "";
      if (!TRUSTED_ASSOCIATIONS.has(association)) {
        skipped.push({
          issue: issue.number,
          reason: `untrusted author_association (${association || "NONE"})`,
        });
        continue;
      }

      const route = routeFromLabels(issue.labels);
      if (!route) {
        skipped.push({
          issue: issue.number,
          reason: "missing allowlisted route:<workflow> label",
        });
        continue;
      }

      const externalId = `github:issue:${issue.number}`;
      const existing = await tasks.list({ metadata: { externalId } });
      if (existing.items.length > 0) {
        skipped.push({ issue: issue.number, reason: "already tracked" });
        continue;
      }

      const title = sanitizeText(issue.title, MAX_TITLE_CHARS);
      const body = sanitizeText(issue.body ?? "", MAX_BODY_CHARS);
      const scope = sanitizeScope(SCOPE_LINE.exec(body)?.[1]);
      if (route === "package-audit" && !scope) {
        skipped.push({
          issue: issue.number,
          reason: "package-audit requires a safe `scope: <path>` line",
        });
        continue;
      }

      await tasks.create({
        description: `Source: ${issue.html_url}\nAuthor: ${issue.user?.login ?? "unknown"} (${association})\n\n${body}`,
        metadata: {
          attempt: 1,
          externalId,
          issueNumber: issue.number,
          route,
          sanitized: true,
          ...(scope === undefined ? {} : { scope }),
          source: "github",
          url: issue.html_url,
        },
        tags: ["intake", `route:${route}`, "stage:queued"],
        title: `Issue #${issue.number}: ${title}`,
      });
      created.push(issue.number);
    }

    const summary = { created, inspected: issues.length, skipped };
    if (created.length > 0) {
      const version = await artifact.write(
        "github-issue-intake.json",
        JSON.stringify(summary, null, 2)
      );
      await feed.post({
        artifact: version,
        caption: `Queued ${created.length} intake task(s): ${created.map((n) => `#${n}`).join(", ")}`,
        title: `Intake queued ${created.length} task(s)`,
      });
    }
    return summary;
  });

export const githubIssueIntakeSchedule =
  schedule(githubIssueIntake).every("1h");

async function handleQueued(task: Task): Promise<void> {
  if (task.status !== "open" || task.metadata.sanitized !== true) {
    await promote(task, "rejected", {
      metadata: { error: "task is not open and sanitized" },
      status: "cancelled",
    });
    return;
  }
  const route =
    typeof task.metadata.route === "string" ? task.metadata.route : "";
  if (!ALLOWED_ROUTES.has(route)) {
    await promote(task, "rejected", {
      metadata: { error: `disallowed route "${route}"` },
      status: "cancelled",
    });
    return;
  }
  const runId = await dispatchRoute(route as IntakeRoute, task);
  if (runId === null) {
    await promote(task, "rejected", {
      metadata: { error: "invalid or missing route parameters" },
      status: "cancelled",
    });
    return;
  }
  await promote(task, "running", { metadata: { runId }, status: "active" });
  feed.log(`Intake routed ${task.id} → ${route} (run ${runId})`);

  // Guard against fast runs that settled before metadata.runId was persisted.
  const current = await run.get(runId);
  if (
    current &&
    (current.status === "complete" ||
      current.status === "failed" ||
      current.status === "cancelled")
  ) {
    const refreshed = await tasks.get(task.id);
    if (refreshed && stageOf(refreshed) === "running") {
      await settleTaskForRun(refreshed, current.status, current.error);
    }
  }
}

export const intakeRouter = observe(
  tasks,
  async (event) => {
    for (const delta of event.data.tasks) {
      const task = delta.after;
      if (!task?.tags.includes("intake")) {
        continue;
      }
      const stage = stageOf(task);
      if (stage === undefined || stage === stageOf(delta.before)) {
        continue;
      }

      switch (stage) {
        case "queued":
          await handleQueued(task);
          break;
        case "review":
          await promote(task, "done", { status: "completed" });
          feed.log(
            `Intake completed review for ${task.title} (run ${String(task.metadata.runId ?? "unknown")})`
          );
          break;
        case "retry": {
          const nextAttempt =
            (typeof task.metadata.attempt === "number"
              ? task.metadata.attempt
              : 1) + 1;
          await promote(task, "queued", {
            metadata: { attempt: nextAttempt, lastError: null },
            status: "open",
          });
          feed.log(`Intake re-queued ${task.id} (attempt ${nextAttempt})`);
          break;
        }
        default:
          break;
      }
    }
  },
  { name: "intake-router", types: ["tasks.changed"] }
);

export const intakeRunWatcher = observe(
  run,
  async (event) => {
    if (
      event.type !== "run.completed" &&
      event.type !== "run.failed" &&
      event.type !== "run.cancelled"
    ) {
      return;
    }
    const matched = await tasks.list({
      metadata: { runId: event.data.runId },
    });
    if (matched.items.length === 0) {
      return;
    }
    const details = await run.get(event.data.runId);
    let status = "failed";
    if (event.type === "run.completed") {
      status = "complete";
    } else if (event.type === "run.cancelled") {
      status = "cancelled";
    }
    for (const task of matched.items) {
      if (stageOf(task) === "running") {
        await settleTaskForRun(task, status, details?.error);
      }
    }
  },
  {
    name: "intake-run-watcher",
    types: ["run.completed", "run.failed", "run.cancelled"],
  }
);
