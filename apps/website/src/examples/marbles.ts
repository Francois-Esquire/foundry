import { assetRepositoryPath } from "@foundry/assets";
import inventorySource from "@foundry/assets/examples/marbles/inventory.ts?raw";
import loopSource from "@foundry/assets/examples/marbles/outer-loop.ts?raw";
import prePushSource from "@foundry/assets/examples/marbles/pre-push.ts?raw";
import triggerSource from "@foundry/assets/examples/marbles/triggers.ts?raw";

export const inventory = {
  path: assetRepositoryPath("examples/marbles/inventory.ts"),
  source: inventorySource,
};
export const outerLoop = {
  path: assetRepositoryPath("examples/marbles/outer-loop.ts"),
  source: loopSource,
};
export const prePush = {
  path: assetRepositoryPath("examples/marbles/pre-push.ts"),
  source: prePushSource,
};
export const triggers = {
  path: assetRepositoryPath("examples/marbles/triggers.ts"),
  source: triggerSource,
};
