import { feed, step, workspace } from "@foundry.sh/marbles";

export const inventory = step("inventory").do(async () => {
  const files = await workspace.current.files();
  feed.log(`Found ${files.length} files`);
  return { files: files.length };
});
