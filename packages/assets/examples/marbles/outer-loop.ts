import { observe, run, step, tasks } from "@foundry.sh/marbles";
import { TaskError } from "@foundry.sh/marbles/lib";
import { z } from "zod";

export const checkTask = step("check-task")
  .input(z.object({ task: z.string() }))
  .do(async ({ task }) => {
    const tests = await run.exec(["bun", "test"], { throwOnError: false });
    await tasks.update(task, { metadata: { exitCode: tests.exitCode } });
    await tasks.complete(task);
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

export const dispatchChecks = observe(tasks, async () => {
  const ready = await tasks.ready({ tags: { all: ["checks"] } });
  for (const task of ready.items) {
    const attempt = Number(task.metadata.attempt ?? 0);
    await run.enqueue(
      checkTask,
      { task: task.id },
      { key: `check-task:${task.id}:attempt-${attempt}` }
    );
    await claim(task.id, task.revision);
  }
});

export const flagFailures = observe(
  run,
  async (event) => {
    const view = await run.get(event.data.runId);
    const input = view?.input as { task?: string } | undefined;
    const task = input?.task ? await tasks.get(input.task) : null;
    if (view?.name !== "check-task" || !task) {
      return;
    }
    await tasks.update(task.id, {
      metadata: {
        attempt: Number(task.metadata.attempt ?? 0) + 1,
        failure: view.error ?? "failed",
      },
      tags: ["needs-owner"],
    });
  },
  { types: ["run.cancelled", "run.failed"] }
);
