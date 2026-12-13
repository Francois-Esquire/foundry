import { monitor, schedule } from "@foundry.sh/marbles";
import { prePush } from "./pre-push";

export const nightlyCheck = schedule(prePush).at({ hour: 2 });

export const sourceWatch = monitor("src/**/*.ts")
  .name("source")
  .every("10m")
  .do(({ files }) => {
    if (files?.modified.length) {
      return prePush();
    }
  });
