import { assetRepositoryPath } from "@foundry/assets";
import inventorySource from "@foundry/assets/examples/marbles/inventory.ts?raw";
import prePushSource from "@foundry/assets/examples/marbles/pre-push.ts?raw";

export const inventory = {
  path: assetRepositoryPath("examples/marbles/inventory.ts"),
  source: inventorySource,
};
export const prePush = {
  path: assetRepositoryPath("examples/marbles/pre-push.ts"),
  source: prePushSource,
};

export function prePushFor(provider: string) {
  const source = prePush.source.replace(
    'name: "diff-reviewer",',
    `name: "diff-reviewer",\n  provider: "${provider}",`
  );
  if (source === prePush.source) {
    throw new Error("Missing diff reviewer in the pre-push example");
  }
  return source;
}
