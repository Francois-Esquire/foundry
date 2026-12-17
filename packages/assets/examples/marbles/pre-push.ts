import { agent, step, workflow } from "@foundry.sh/marbles";

const lint = step("lint").exec("bun run lint");
const tests = step("tests").exec("bun run test");

export const reviewer = agent({
  name: "diff-reviewer",
  prompt: "Report bugs by file and line. Do not edit files.",
});

const review = step("review").do(
  async () => (await reviewer.generate("Review `git diff HEAD`.")).text
);

export const prePush = workflow("pre-push").parallel({ lint, review, tests });
