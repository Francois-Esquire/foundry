import { activeHost } from "~/authoring/runtime";
import { pushFeedEntry, writeRunLog } from "~/lib/definitions/context";
import type { Feed, FeedPushInput } from "~/lib/definitions/types";
import { createLog } from "~/lib/shared/log";

const feedLog = createLog((level, message) => {
  let hostLog: ReturnType<typeof activeHost>;
  try {
    hostLog = activeHost();
  } catch {
    hostLog = undefined;
  }
  writeRunLog(level, message, hostLog?.bindings.log);
});

export const feed: Feed = Object.freeze({
  log: feedLog,
  push(entry: FeedPushInput): Promise<void> {
    return pushFeedEntry(entry);
  },
});
