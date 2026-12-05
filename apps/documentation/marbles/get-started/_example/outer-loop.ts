import { observe, runs, step, tasks, workflow } from "@foundry.sh/marbles";
import { TaskError } from "@foundry.sh/marbles/lib";
import { z } from "zod";

const checkTask = step("check-task")
  .input(z.object({ task: z.string() }))
  .do(async ({ input, exec }) => {
    const tests = await exec(["bun", "test"], { check: false });
    await tasks.update(input.task, { metadata: { exitCode: tests.exitCode } });
    await tasks.complete(input.task);
    return { exitCode: tests.exitCode };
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

observe(tasks, async function dispatchChecks() {
  const ready = await tasks.ready({ tags: { all: ["checks"] } });
  for (const task of ready.items) {
    const attempt = Number(task.metadata.attempt ?? 0);
    await checkTask.enqueue(
      { task: task.id },
      { key: `check-task:${task.id}:attempt-${attempt}` }
    );
    await claim(task.id, task.revision);
  }
});

observe(
  workflow,
  async function flagFailures(event) {
    const run = await runs.get(event.data.runId);
    const input = run?.input as { task?: string } | undefined;
    const task = input?.task ? await tasks.get(input.task) : null;
    if (run?.name !== "check-task" || !task) {
      return;
    }
    await tasks.update(task.id, {
      metadata: {
        attempt: Number(task.metadata.attempt ?? 0) + 1,
        failure: run.error ?? "failed",
      },
      tags: ["needs-owner"],
    });
  },
  { types: ["run.cancelled", "run.failed"] }
);
