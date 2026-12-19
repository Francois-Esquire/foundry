import { observe, run, step, tasks, workflow } from "@foundry.sh/marbles";
import { TaskError } from "@foundry.sh/marbles/lib";
import { z } from "zod";
import { build as buildStep } from "./_factory/build";
import { deliver as deliverWorkflow } from "./_factory/deliver";
import { factoryFailures as failureObserver } from "./_factory/revise";
import { verify as verifyWorkflow } from "./_factory/verify";
import { branchOf, workInput } from "./_factory/work";

export const build = buildStep;
export const verify = verifyWorkflow;
export const deliver = deliverWorkflow;
export const factoryFailures = failureObserver;

const issue = z.object({
  body: z.string(),
  title: z.string(),
  url: z.string(),
});

async function findByIssue(issueNumber: number): Promise<string | undefined> {
  let cursor: number | undefined;
  do {
    const page = await tasks.list({
      ...(cursor === undefined ? {} : { cursor }),
      tags: { all: ["factory"] },
    });
    const existing = page.items.find(
      (candidate) => candidate.metadata.issue === issueNumber
    );
    if (existing) {
      return existing.id;
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
}

export const factoryImport = step("factory-import")
  .input(z.object({ issue: z.number().int().positive() }))
  .do(async ({ issue: issueNumber }) => {
    const existing = await findByIssue(issueNumber);
    if (existing) {
      return { task: existing };
    }
    const view = await run.exec([
      "gh",
      "issue",
      "view",
      String(issueNumber),
      "--json",
      "title,body,url",
    ]);
    const { body, title, url } = issue.parse(JSON.parse(view.stdout));
    const task = await tasks.create({
      description: `${body}\n\n${url}`,
      metadata: { issue: issueNumber },
      tags: ["factory"],
      title,
    });
    return { task: task.id };
  });

export const change = workflow("factory-change")
  .input(workInput)
  .do(async ({ task }) => {
    const commit = await run.invoke(build, { task });
    return run.invoke(verify, { branch: branchOf(task), commit, task });
  });

async function claim(id: string, revision: number): Promise<void> {
  try {
    await tasks.start(id, {
      expectedRevision: revision,
      requireReady: true,
    });
  } catch (error) {
    if (
      error instanceof TaskError &&
      ["revision_conflict", "not_ready"].includes(error.code)
    ) {
      return;
    }
    throw error;
  }
}

export const dispatchFactory = observe(tasks, async () => {
  const ready = await tasks.ready({ tags: { all: ["factory"] } });
  for (const task of ready.items) {
    const attempt = Number(task.metadata.attempts ?? 0);
    await run.enqueue(
      change,
      { task: task.id },
      { key: `factory-change:${task.id}:attempt-${attempt}` }
    );
    await claim(task.id, task.revision);
  }
});
