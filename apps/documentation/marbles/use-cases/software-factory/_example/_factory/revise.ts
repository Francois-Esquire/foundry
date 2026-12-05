import { observe, run, tasks } from "@foundry.sh/marbles";

const maxAttempts = 3;

export async function sendBack(id: string, findings: string): Promise<void> {
  const task = await tasks.get(id);
  if (!task) {
    return;
  }
  const attempts = Number(task.metadata.attempts ?? 0) + 1;
  if (attempts >= maxAttempts) {
    await tasks.update(id, {
      metadata: { attempts, findings },
      tags: ["needs-owner"],
    });
    return;
  }
  await tasks.update(id, {
    metadata: { attempts, findings },
    status: "open",
  });
}

export const factoryFailures = observe(
  run,
  async (event) => {
    const { runId } = event.data;
    const view = await run.get(runId);
    const input = view?.input as { task?: string } | undefined;
    const task = input?.task ? await tasks.get(input.task) : null;
    if (!(view?.name.startsWith("factory-") && task)) {
      return;
    }
    if (task.metadata.failedRun === runId) {
      return;
    }
    await tasks.update(task.id, {
      metadata: {
        attempts: Number(task.metadata.attempts ?? 0) + 1,
        failedRun: runId,
        failure: `${view.name}: ${view.error ?? "failed"}`,
      },
      tags: ["needs-owner"],
    });
  },
  { types: ["run.cancelled", "run.failed"] }
);
