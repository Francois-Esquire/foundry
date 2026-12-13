import {
  agent,
  artifact,
  feed,
  run,
  type SessionRef,
  step,
  tasks,
  workflow,
  workspace,
} from "@foundry.sh/marbles";
import { Output } from "ai";
import { z } from "zod";
import { deliver } from "./deliver";
import { sendBack } from "./revise";
import { brief, changeInput } from "./work";

const findings = z.object({
  blockers: z.array(z.object({ file: z.string(), problem: z.string() })),
});
const checked = z.object({ exitCode: z.number(), output: z.string() });

const tests = step("factory-tests")
  .input(changeInput)
  .do(({ commit }) =>
    workspace.current.git.withWorktree({ base: commit }, async () => {
      const install = await run.exec(["bun", "install", "--frozen-lockfile"], {
        check: false,
      });
      const result =
        install.exitCode === 0
          ? await run.exec(["bun", "test"], { check: false })
          : install;
      return {
        exitCode: result.exitCode,
        output: `${result.stdout}${result.stderr}`.slice(-4000),
      };
    })
  );

const reviewer = agent({
  name: "factory-reviewer",
  prompt:
    "Review the checked-out commit against the task and its acceptance criteria. Compare it with your earlier findings. Each blocker names a file and the problem. Separate defects from preferences. Do not edit files.",
});

const review = step("factory-review")
  .input(changeInput)
  .do(({ commit, task }) =>
    workspace.current.git.withWorktree({ base: commit }, async () => {
      const earlier = (await tasks.get(task))?.metadata.reviewer as
        | SessionRef
        | undefined;
      const session = await reviewer.session(
        earlier ? { session: earlier } : {}
      );
      const reply = await session.generate(
        `${await brief(task)}\n\nReview ${commit}.`,
        { output: Output.object({ schema: findings }) }
      );
      await tasks.update(task, {
        metadata: { reviewer: JSON.parse(JSON.stringify(session.ref)) },
      });
      return findings.parse(reply.output);
    })
  );

const evidence = artifact({
  name: "Factory verification",
  type: "text/markdown",
});

const verdict = step("factory-verdict")
  .input(changeInput.extend({ review: findings, tests: checked }))
  .do(
    async ({
      branch,
      commit,
      review: reviewResult,
      task,
      tests: testResult,
    }) => {
      const passed =
        testResult.exitCode === 0 && reviewResult.blockers.length === 0;
      const body = [
        `Tests exited ${testResult.exitCode}.`,
        ...reviewResult.blockers.map(
          (blocker) => `- ${blocker.file}: ${blocker.problem}`
        ),
      ].join("\n");
      const version = await feed.artifact(
        evidence,
        { "tests.txt": testResult.output, "verdict.md": body },
        {
          body,
          title: `${task} ${passed ? "verified" : "needs changes"} at ${commit.slice(0, 8)}`,
        }
      );
      if (passed) {
        await run.enqueue(
          deliver,
          { branch, commit, evidence: version.id, task },
          { key: `factory-deliver:${commit}` }
        );
      } else {
        await sendBack(task, body);
      }
      return { evidence: version.id, passed };
    }
  );

export const verify = workflow("factory-verify")
  .input(changeInput)
  .do((input) =>
    verdict.parallel(
      { review: review({}, input), tests: tests({}, input) },
      input
    )
  );
