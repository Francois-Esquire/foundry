# Recipe: Research Pipelines

> Generated for offline use from `apps/documentation/marbles/use-cases/research-pipeline.md`. Do not edit this copy; edit the documentation and run `bun run --cwd apps/marbles knowledge:sync`.

## The problem

Someone on your team owns a recurring question. Which runtime should we
target next quarter? What changed in the upstream API this month? Every week
they open the same tabs, skim the same changelogs, and paste a summary into a
doc. When they ask an agent instead, the answer reads well and cites pages that
do not say what the summary claims, or do not exist. Nobody can tell which
sentences were checked, so nobody trusts the doc, and the work starts over.

## The outcome

Once this runs, each research question is a task with its scope and acceptance
criteria. Every Monday, and whenever a watched release feed changes, Marbles:

- fetches the sources you named, plus recent release pages found with `gh`;
- asks a researcher agent for claims, each with a URL and a quoted excerpt;
- re-fetches every cited URL in code and keeps a claim only when its excerpt is
  on the page;
- has a writer draft the brief from the verified evidence alone, and a reviewer
  on another provider score it against that evidence;
- records the brief, evidence, rejected claims, and review as one artifact
  version, with what changed since the last published brief;
- waits for a person before it writes `docs/research/<slug>.md` on a branch
  and opens a pull request.

A claim that fails verification never reaches the draft. It stays in the
artifact under `rejected`, with the reason, so you can see what the agent tried
to say.

## Primitives used

| Primitive | Its job here |
| --- | --- |
| [`tasks`](https://francois-esquire.github.io/foundry/marbles/core/tasks) | Holds each question, its sources, and what was last published. |
| [`schedule`](https://francois-esquire.github.io/foundry/marbles/core/triggers/schedules) | Queues every open research task each Monday. |
| [`monitor`](https://francois-esquire.github.io/foundry/marbles/core/triggers/monitors#http-monitors) | Queues the tasks that watch a release feed when it changes. |
| [`run.exec`](../primitives.md#run) | Lists recent release pages with `gh api`. |
| [`durable`](../operations.md#durable) | Keeps each fetch and each check, so a retry does not fetch again. |
| [`agent`](https://francois-esquire.github.io/foundry/marbles/core/agents) | Researcher, writer, and reviewer, each with structured output where code reads it. |
| [`bail`](../operations.md#bail) | Stops a run with no readable sources or nothing verified instead of retrying it. |
| [`artifact`](https://francois-esquire.github.io/foundry/marbles/core/artifacts) | Stores the brief, sources, evidence, and review per run. |
| [`feed`](https://francois-esquire.github.io/foundry/marbles/core/runtime/feed) | Shows each draft and its score. |
| [`run.ask.approval`](../operations.md#approvals--questions) | Gates publication on a person. |
| [`worktree`](https://francois-esquire.github.io/foundry/marbles/core/environments/workspaces#git-worktrees-worktree) | Writes the brief in a separate checkout before the push. |
| [`observe`](https://francois-esquire.github.io/foundry/marbles/core/triggers/observers) | Flags the task when a research run fails. |

## How it is composed

```text
schedule (Mon 08:00) ──┐
monitor (release feed) ┴─▶ run.enqueue(research, { task }, { key })
                                         │
research: gather ─▶ investigate ─▶ verify ─▶ draft ─▶ approve ─▶ publish
          (fetch,    (researcher,   (re-fetch,  (writer,   (person)   (worktree,
           gh api)    quotes)        match)      reviewer)             push, PR)
```

Each stage is a step, so its result is recorded. A failure in `verify`
retries `verify` alone; `gather` is not run again. The approval sits in its
own step, so the push in `publish` runs once, after the answer.

A research question is a task. Its title names the question, its description
holds the scope and acceptance criteria, and its metadata lists where to look.
Save this as `.foundry/marbles/research-question.ts` so you can file questions
with `marbles trigger`:

```ts
import { step, tasks } from "@foundry.sh/marbles";
import { z } from "zod";

export const researchQuestion = step("research-question")
  .input(
    z.object({
      done: z.string(),
      feed: z.string().url().optional(),
      repos: z.array(z.string()).default([]),
      scope: z.string(),
      sources: z.array(z.string().url()).default([]),
      title: z.string(),
    })
  )
  .do(async ({ done, feed, repos, scope, sources, title }) => {
    const task = await tasks.create({
      description: `Scope: ${scope}\n\nDone when: ${done}`,
      metadata: { repos, sources, ...(feed === undefined ? {} : { feed }) },
      tags: ["research"],
      title,
    });
    return { task: task.id };
  });
```

For example:

```sh
marbles trigger research-question --input '{"title":"What changed in Bun for our toolchain","scope":"Bun releases since 1.2 that affect our test runner and bundler.","done":"Each change names the release, the affected feature, and whether we need to act.","repos":["oven-sh/bun"],"sources":["https://bun.sh/docs/cli/test"],"feed":"https://api.github.com/repos/oven-sh/bun/releases/latest"}'
```

### Evidence

Save this as `.foundry/marbles/_research/evidence.ts`. The leading underscore
keeps it out of discovery; `research.ts` imports it.

```ts
import { agent, bail, durable, run, step, tasks } from "@foundry.sh/marbles";
import { z } from "zod";

const MARKUP = /<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/gi;
const SPACE = /\s+/g;
const PAGE_CHARS = 20_000;
const MIN_QUOTE = 40;

const researchInput = z.object({ task: z.string() });
const source = z.object({
  status: z.number(),
  text: z.string(),
  url: z.string(),
});
const claim = z.object({
  claim: z.string(),
  quote: z.string(),
  url: z.string(),
});
const cited = z.object({ claims: z.array(claim) });
const gathered = researchInput.extend({ sources: z.array(source) });
const investigated = researchInput.extend({
  claims: z.array(claim),
  sources: z.array(z.string()),
});

const verified = researchInput.extend({
  evidence: z.array(claim),
  rejected: z.array(claim.extend({ reason: z.string() })),
});

const plain = (html: string): string =>
  html.replace(MARKUP, " ").replace(SPACE, " ").trim();

async function read(url: string): Promise<z.infer<typeof source>> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    return { status: response.status, text: plain(await response.text()), url };
  } catch {
    return { status: 0, text: "", url };
  }
}

export const gather = step("research-gather")
  .input(researchInput)
  .config({ retry: { maxAttempts: 3 } })
  .do(async ({ task: id }) => {
    const task = await tasks.get(id);
    if (!task) {
      return bail({ reason: "task-missing", task: id });
    }
    const urls = z.array(z.string()).parse(task.metadata.sources ?? []);
    for (const repo of z.array(z.string()).parse(task.metadata.repos ?? [])) {
      const releases = await run.exec([
        "gh",
        "api",
        `repos/${repo}/releases?per_page=5`,
        "--jq",
        ".[].html_url",
      ]);
      urls.push(...releases.stdout.split("\n").filter(Boolean));
    }
    const sources: z.infer<typeof source>[] = [];
    for (const url of new Set(urls)) {
      const page = await durable(`research-read:${url}`, async () => {
        const fetched = await read(url);
        return { ...fetched, text: fetched.text.slice(0, PAGE_CHARS) };
      }, [run.id, url]);
      sources.push(page);
    }
    return { sources, task: id };
  });

const researcher = agent({
  name: "researcher",
  prompt:
    "Answer the research question from the supplied sources only. Each claim names the url it came from and quotes at least one full sentence from that source, word for word. Leave out anything you cannot quote. Do not edit files.",
});

export const investigate = step("research-investigate")
  .input(gathered)
  .config({ profile: "read-only", timeout: "15m" })
  .do(async ({ sources, task: id }) => {
    const task = await tasks.get(id);
    const pages = sources
      .filter((page) => page.status >= 200 && page.status < 300 && page.text)
      .map((page) => `<source url="${page.url}">\n${page.text}\n</source>`);
    if (pages.length === 0) {
      return bail({ reason: "no-readable-sources", task: id });
    }
    const reply = await researcher.generate(
      `# ${task?.title ?? id}\n\n${task?.description ?? ""}\n\n${pages.join("\n\n")}`,
      { output: cited }
    );
    const urls = sources.map((page) => page.url);
    return { claims: reply.output.claims, sources: urls, task: id };
  });

export const verify = step("research-verify")
  .input(investigated)
  .config({ retry: { maxAttempts: 3 } })
  .do(async ({ claims, sources, task }) => {
    const evidence: z.infer<typeof claim>[] = [];
    const rejected: z.infer<typeof verified>["rejected"] = [];
    for (const [index, item] of claims.entries()) {
      const quote = plain(item.quote).toLowerCase();
      if (!sources.includes(item.url)) {
        rejected.push({ ...item, reason: "not one of the gathered sources" });
        continue;
      }
      if (quote.length < MIN_QUOTE) {
        rejected.push({ ...item, reason: "quote too short to check" });
        continue;
      }
      const check = await durable(`research-check:${index}`, async () => {
        const page = await read(item.url);
        return {
          found: page.text.toLowerCase().includes(quote),
          status: page.status,
        };
      }, [run.id, item.url, quote]);
      if (check.found) {
        evidence.push(item);
      } else {
        const reason =
          check.status >= 200 && check.status < 300
            ? "quote not found on the page"
            : `page returned ${check.status}`;
        rejected.push({ ...item, reason });
      }
    }
    if (evidence.length === 0) {
      return bail({ reason: "no-verified-evidence", rejected, task });
    }
    return { evidence, rejected, task };
  });
```

`gather` and `verify` call `durable` once per URL with a name of their own and
the URL in the dependencies. When a retry runs the step again, every fetch or
check that already finished returns its stored result. A stored result belongs
to the step's name, not to one run, so the dependencies also hold `run.id`:
next week's run fetches every page again instead of reusing this week's. A
page that times out or refuses the request is kept with status `0`, so one
dead link does not fail the run.

`verify` is the reason you can trust the brief. It does not ask a model
whether a claim is supported. It rejects any URL that `gather` did not fetch,
so code never requests an address a model chose. Then it fetches the cited
page again, strips markup and whitespace, and checks that the quoted excerpt
is on it. An invented URL, a quote from the wrong page, or a paraphrase in
quote marks fails here.

### Draft and publish

Save this as `.foundry/marbles/_research/publish.ts`:

```ts
import {
  agent,
  artifact,
  bail,
  feed,
  run,
  step,
  tasks,
  workspace,
  worktree,
} from "@foundry.sh/marbles";
import { z } from "zod";

const CITATION = /(?<!\w(?:\[\d+\])*)\[([1-9]\d*)\](?![(:])/g;
const SLUG = /[^a-z0-9]+/g;
const EDGES = /^-+|-+$/g;
const researchInput = z.object({ task: z.string() });
const claim = z.object({
  claim: z.string(),
  quote: z.string(),
  url: z.string(),
});
const verified = researchInput.extend({
  evidence: z.array(claim),
  rejected: z.array(claim.extend({ reason: z.string() })),
});
const scored = z.object({
  score: z.number(),
  unsupported: z.array(z.string()),
});
const drafted = researchInput.extend({
  brief: z.string(),
  slug: z.string(),
  summary: z.string(),
  urls: z.array(z.string()),
  version: z.string(),
});

const writer = agent({
  name: "research-writer",
  prompt:
    "Write a research brief that answers the question from the numbered evidence only. Cite each factual sentence with its evidence number, like [2]. Start with what changed since the previous brief. Say plainly what the evidence does not settle. Do not edit files.",
});

const reviewer = agent({
  name: "research-reviewer",
  prompt:
    "Score from 0 to 5 how well the numbered evidence supports the brief. List every sentence the evidence does not support. Do not edit files.",
  provider: "codex",
});

export const draft = step("research-draft")
  .input(verified)
  .config({ profile: "read-only", retry: { maxAttempts: 2 }, timeout: "15m" })
  .do(async ({ evidence, rejected, task: id }) => {
    const task = await tasks.get(id);
    if (!task) {
      return bail({ reason: "task-missing", task: id });
    }
    const slug =
      task.title
        .toLowerCase()
        .replace(SLUG, "-")
        .slice(0, 60)
        .replace(EDGES, "") || id;
    const previous = await workspace.readText(`docs/research/${slug}.md`);
    const numbered = evidence
      .map(
        (item, i) => `[${i + 1}] ${item.claim}\n> ${item.quote}\n${item.url}`
      )
      .join("\n\n");
    const written = await writer.generate(
      `# ${task.title}\n\n${task.description ?? ""}\n\n## Evidence\n\n${numbered}\n\n## Previous brief\n\n${previous ?? "None."}`
    );
    const cites = [...written.text.matchAll(CITATION)].map((m) => Number(m[1]));
    if (cites.length === 0 || cites.some((n) => n < 1 || n > evidence.length)) {
      throw new Error("The brief has no citations or cites missing evidence.");
    }
    const review = await reviewer.generate(
      `## Evidence\n\n${numbered}\n\n## Brief\n\n${written.text}`,
      { output: scored }
    );
    const urls = [...new Set(evidence.map((item) => item.url))];
    const before = z.array(z.string()).parse(task.metadata.published ?? []);
    const added = urls.filter((url) => !before.includes(url));
    const dropped = before.filter((url) => !urls.includes(url));
    const sources = evidence
      .map((item, i) => `${i + 1}. ${item.url}\n   > ${item.quote}`)
      .join("\n");
    const brief = `${written.text}\n\n## Sources\n\n${sources}\n`;
    const version = await artifact.write(
      artifact({ name: `Research: ${task.title}`, type: "text/markdown" }),
      {
        "brief.md": brief,
        "evidence.json": JSON.stringify({ evidence, rejected }, null, 2),
        "review.json": JSON.stringify(review.output, null, 2),
        "sources.json": JSON.stringify({ added, dropped, urls }, null, 2),
      }
    );
    const summary = `Reviewer score ${review.output.score}/5. ${evidence.length} claims verified, ${rejected.length} rejected, ${review.output.unsupported.length} sentences flagged. Sources: ${added.length} new, ${dropped.length} dropped.`;
    await feed.post({ artifact: version, caption: summary, title: task.title });
    return { brief, slug, summary, task: id, urls, version: version.id };
  });

export const approve = step("research-approve")
  .input(drafted)
  .do(async (input) => {
    const answer = await run.ask.approval({
      body: `${input.summary}\n\nThe brief, evidence, rejected claims, and review are in artifact version ${input.version}. Approval writes docs/research/${input.slug}.md on a branch and opens a pull request.`,
      title: `Publish research "${input.slug}"?`,
    });
    return { ...input, approved: answer.approved, note: answer.note ?? "" };
  });

export const publish = step("research-publish")
  .input(drafted.extend({ approved: z.boolean(), note: z.string() }))
  .do(async ({ approved, brief, note, slug, task, urls, version }) => {
    if (!approved) {
      await tasks.update(task, { metadata: { declined: { note, version } } });
      return { published: false };
    }
    const branch = `research/${slug}-${version.slice(0, 8)}`;
    await using wt = await worktree.create({ branch });
    await wt.write(`docs/research/${slug}.md`, brief);
    await wt.exec(["git", "add", "docs/research"]);
    await wt.exec(["git", "commit", "-m", `docs(research): update ${slug}`]);
    await wt.exec(["git", "push", "origin", branch]);
    const pr = await wt.exec([
      "gh",
      "pr",
      "create",
      "--fill",
      "--head",
      branch,
    ]);
    const pullRequest = pr.stdout.trim();
    await tasks.update(task, { metadata: { published: urls, pullRequest } });
    return { published: true, pullRequest };
  });
```

The writer gets the numbered evidence and the brief now on your checkout, so
it can open with what changed. Before any model judges the draft, code checks
that it cites something and that every citation number points at verified
evidence. A citation is a bracketed number on its own, like `[3]`; code such
as `items[0]` and Markdown links are not counted. A draft that fails gets
one more try. Only then does the reviewer,
on Codex, score the draft against the same evidence. The reviewer runs on a
different provider so the writer's blind spots are less likely to be its own.

The published brief ends with a numbered source list in the same order as
the evidence the writer saw, so `[3]` in the text is item 3 in the list,
with its URL and the quote that was checked. Two claims from one page get
two entries.

The slug comes from the task title, cut to 60 characters with leading and
trailing hyphens removed. A title with no letters or digits uses the task
id.

`sources.json` records which sources are new since the last approval and
which dropped out. The baseline is the URL list in the task's `published`
metadata, written only when a person approves.

### The pipeline

Save this as `.foundry/marbles/research.ts`. It is the only discovered file:
it chains the six steps and declares what starts them.

```ts
import {
  monitor,
  observe,
  run,
  schedule,
  tasks,
  workflow,
} from "@foundry.sh/marbles";
import { z } from "zod";
import { gather, investigate, verify } from "./_research/evidence";
import { approve, draft, publish } from "./_research/publish";

const FEED = "https://api.github.com/repos/oven-sh/bun/releases/latest";
const researchInput = z.object({ task: z.string() });

export const research = workflow("research")
  .input(researchInput)
  .next(gather)
  .next(investigate)
  .next(verify)
  .next(draft)
  .next(approve)
  .next(publish);

async function queue(key: string, feed?: string): Promise<void> {
  const open = await tasks.list({
    ...(feed === undefined ? {} : { metadata: { feed } }),
    status: "open",
    tags: { all: ["research"] },
  });
  for (const task of open.items) {
    if (task.tags.includes("needs-owner")) {
      continue;
    }
    await run.enqueue(
      research,
      { task: task.id },
      { key: `research:${task.id}:${key}` }
    );
  }
}

export const weekly = schedule("research-weekly")
  .at({ hour: 8, weekday: "mon" })
  .do(() => queue(new Date().toISOString().slice(0, 10)));

export const releases = monitor(FEED)
  .name("research-feed")
  .every("1h")
  .strict()
  .do(async ({ change }) => {
    if (change.kind !== "http") {
      return;
    }
    const tag = (change.current as { tag_name?: string } | null)?.tag_name;
    if (tag) {
      await queue(`release-${tag}`, FEED);
    }
  });

export const researchFailures = observe(
  run,
  async (event) => {
    const view = await run.get(event.data.runId);
    const id = (view?.input as { task?: string } | undefined)?.task;
    const task = id ? await tasks.get(id) : null;
    if (
      view?.name !== "research" ||
      !task ||
      task.tags.includes("needs-owner")
    ) {
      return;
    }
    await tasks.update(task.id, {
      metadata: { failedRun: view.id, failure: view.error ?? "failed" },
      tags: [...task.tags, "needs-owner"],
    });
  },
  { types: ["run.failed"] }
);
```

Each launch is keyed by task and occasion: the date for the schedule, the
release tag for the monitor. The schedule handler and the monitor handler only
queue runs; the work happens in `research`.

## Observing it

- **Feed.** Each draft posts an entry titled with the question. The caption
  has the reviewer's score, how many claims were verified and rejected, how
  many sentences the reviewer flagged, and how the sources changed. The entry
  links the artifact version.
- **Artifact.** Open `brief.md` to read the draft, `evidence.json` for every
  verified quote and every rejected claim with its reason, `review.json` for
  the reviewer's flags, and `sources.json` for the source diff.
- **Dashboard.** `marbles` shows each `research` run step by step. A run
  parked on its approval shows as suspended.
- **CLI.** `marbles list` shows `research`, `research-question`, `research-weekly`,
  `research-feed`, and `researchFailures`. `marbles runs list` lists recent
  runs.
- **Code.** `run.list({ name: "research" })` returns recent runs with their
  status and output; `run.get(id)` returns one with its input, so you can find
  its task.

Read `rejected` now and then. A researcher that keeps citing pages it never
received, or paraphrasing inside quote marks, needs a better prompt, and the
list shows you which.

## Where people decide

Publication is the only place the pipeline acts outside your machine, and it
waits for a person. `research-approve` asks:

- **Title:** `Publish research "<slug>"?`
- **Body:** the summary line from the Feed, the artifact version holding the
  brief and evidence, and the exact file the approval writes.

Open `marbles`, press `Shift+F`, read the brief in the artifact, and approve
or decline with a note.

- **Approved.** `research-publish` writes the brief in a new worktree, commits,
  pushes the branch, opens a pull request, and records the URLs and pull
  request on the task. Merging stays with you and your review rules.
- **Declined.** The note and artifact version go on the task as `declined`.
  Nothing is written. Edit the task's description or sources and the next
  scheduled run uses them.

The approval is in its own step with everything it shows passed in as input.
When the answer arrives, Marbles replays that step's body. The push is in the
next step, so it runs once. See [Approvals](../operations.md#approvals--questions).

## Failure and recovery

- **Flaky sources.** `gather` and `verify` retry up to three times. `durable`
  keeps each finished fetch and check, so a retry does only what is left.
- **A bad draft.** `research-draft` retries once when the citation check
  fails. A second failure fails the run.
- **No readable sources.** When every page failed to load or came back
  empty, `investigate` returns `bail(...)` before the researcher runs, so no
  agent session is spent on nothing.
- **Nothing verified.** `verify` returns `bail(...)` when no claim survives.
  Retrying would fetch the same pages and find the same nothing, so the run
  fails at once with the rejected claims in its error.
- **Duplicate launches.** The schedule keys each launch by task and date, and
  the monitor by task and release tag. A schedule or monitor that fires twice
  for the same occurrence gets the same run back.
- **Waiting on a person.** A suspended approval survives `marbles stop`,
  restarts, and crashes. It releases its pool slot while it waits.
- **Failed runs.** `researchFailures` adds `needs-owner` to the task with the
  run id and error, and `queue` skips that task until you remove the tag. Open the run in `marbles`, fix the cause (a bad source, a
  missing `gh` login, a push rejected by branch protection), remove the tag, and
  run it again with `marbles trigger research --input '{"task":"<id>"}'`.

This pipeline does not prove a claim is true. It proves the cited page says
it, at the moment of the check. A page that renders its text with JavaScript
returns little to `fetch`, so claims from it are rejected; add those sources
as their raw or API URLs. The researcher reads only what `gather` fetched,
and `verify` accepts only those URLs. Whether a harness could browse depends on
the harness and its permissions. To widen the search, add sources to the task
or discovery to `gather`, so code still decides which addresses get fetched.

## Run and adapt it

You need:

- An authenticated agent CLI for the researcher and writer, and Codex for the
  reviewer. Change `provider` on `reviewer` if you use only one.
- An authenticated [GitHub CLI](https://cli.github.com/) for `gh api` and
  `gh pr create`, and an `origin` remote.
- `zod` installed in the project.

File a question with `research-question`, then run one pass by hand with the
task id it returns:

```sh
marbles list
marbles trigger research --input '{"task":"<task id>"}'
```

Answer the approval in `marbles`. When the briefs are useful, keep it running
with `marbles start`.

Ways to adapt it:

- **Post instead of opening a PR.** Replace the worktree in
  `research-publish` with `run.exec(["gh", "issue", "comment", ...])` or a
  chat webhook. Keep the approval in front of it.
- **Watch more feeds.** Add a monitor per feed and give each research task the
  matching `feed` metadata. `queue` launches only the tasks that watch it.
- **Raise the bar.** Fail the run in `research-draft` when the reviewer's
  score is below 3 or it flags any sentence, so weak drafts never reach you.
- **Make it a factory task.** On approval, create a task tagged `factory`
  with the brief's action items, and the
  [Software Factory](software-factory.md#software-factory) builds them.
- **Keep it in budget.** Route the researcher to a smaller model with
  `researcher.extend({ model })`, as in
  [Budgets and routing](https://francois-esquire.github.io/foundry/marbles/concepts/budgets-and-routing).

Related: [Knowledge maintenance](knowledge-maintenance.md)
keeps the docs this pipeline publishes true over time, and
[Evaluations](https://francois-esquire.github.io/foundry/marbles/use-cases/evaluations) tells you whether a new
researcher prompt rejects fewer claims.
