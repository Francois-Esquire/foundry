import type { StorageObserver } from "@foundry/core/storage";
import { watchDirectory } from "@foundry/lib/node/file-watch";
import { polling } from "../observation";

const SKIP = /(^|[\\/])(node_modules|\.git)([\\/]|$)/;

export const nodeObserver: StorageObserver = {
  watch(root, changed, failed) {
    return watchDirectory(root, changed, failed, {
      fallbackPoll: (target, onChanged, onFailed) =>
        polling().watch(target, onChanged, onFailed),
      ignore: (name) => SKIP.test(name),
    });
  },
};
