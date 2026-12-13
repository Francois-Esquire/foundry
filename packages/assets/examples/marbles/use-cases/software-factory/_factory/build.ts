import { agent, step, workspace } from "@foundry.sh/marbles";
import { branchOf, brief, workInput } from "./work";

const builder = agent({
  name: "factory-builder",
  prompt:
    "Plan the change against the task and its acceptance criteria, then implement it with focused tests. Address every finding from the last attempt. Follow the repository's instructions. Commit your work. Do not push.",
});

export const build = step("factory-build")
  .input(workInput)
  .config({ timeout: "30m" })
  .do(async ({ task }) => {
    const branch = branchOf(task);
    return await workspace.withWorktree(
      { branch, reuse: true },
      async (checkout) => {
        const start = await checkout.git.head();
        const session = await builder.session();
        await session.generate(await brief(task));
        const head = await checkout.git.head();
        if (head === start || (await checkout.git.isDirty())) {
          throw new Error("Expected a new commit and a clean checkout.");
        }
        return head;
      }
    );
  });
