import { monitor, run, schedule } from "@foundry.sh/marbles";
import { prePush } from "./pre-push";

export const nightlyCheck = schedule(prePush).at({ hour: 2 });

export const sourceWatch = monitor("src/**/*.ts")
  .name("source")
  .every("10m")
  .do(async ({ files }) => {
    if (files?.modified.length) {
      await run.enqueue(prePush);
    }
  });
