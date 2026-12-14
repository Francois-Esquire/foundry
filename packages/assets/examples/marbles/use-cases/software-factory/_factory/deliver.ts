import { run, step, tasks, workflow } from "@foundry.sh/marbles";
import { z } from "zod";
import { sendBack } from "./revise";
import { changeInput } from "./work";

const candidate = changeInput.extend({ evidence: z.string() });
const decision = z.object({ approved: z.boolean(), note: z.string() });

const approve = step("factory-approve")
  .input(candidate)
  .do(async ({ branch, commit, evidence, task: taskId }) => {
    const task = await tasks.get(taskId);
    const answer = await run.ask.approval({
      body: `Branch ${branch}, verified in artifact version ${evidence}. Approval pushes this commit and opens or updates its pull request.`,
      title: `Ship "${task?.title ?? taskId}" at ${commit.slice(0, 8)}?`,
    });
    return { approved: answer.approved, note: answer.note ?? "" };
  });

const ship = step("factory-ship")
  .input(candidate.extend({ decision }))
  .do(async ({ branch, commit, decision: outcome, task }) => {
    if (!outcome.approved) {
      await sendBack(task, `Declined at review: ${outcome.note}`);
      return { shipped: false };
    }
    const destination = `refs/heads/${branch}`;
    const head = (
      await run.exec(["git", "rev-parse", destination])
    ).stdout.trim();
    if (head !== commit) {
      throw new Error("The branch moved after approval.");
    }
    await run.exec(["git", "push", "origin", `${commit}:${destination}`]);
    const open = await run.exec(
      ["gh", "pr", "view", branch, "--json", "url", "--jq", ".url"],
      { throwOnError: false }
    );
    const title = (await tasks.get(task))?.title ?? branch;
    const url =
      open.exitCode === 0
        ? open.stdout.trim()
        : (
            await run.exec([
              "gh",
              "pr",
              "create",
              "--head",
              branch,
              "--title",
              title,
              "--body",
              `Verified at ${commit}.`,
            ])
          ).stdout.trim();
    await tasks.update(task, { metadata: { pullRequest: url } });
    await tasks.complete(task);
    return { pullRequest: url, shipped: true };
  });

export const deliver = workflow("factory-deliver")
  .input(candidate)
  .build((input) => ship({ decision: approve({}, input) }, input));
