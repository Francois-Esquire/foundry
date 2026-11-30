import { activeHost } from "~/authoring/runtime";
import {
  postFeedArtifact,
  postFeedEntry,
  writeRunLog,
} from "~/lib/definitions/context";
import type {
  ArtifactDefinition,
  ArtifactFiles,
  ArtifactVersion,
  Feed,
  ReportEntry,
} from "~/lib/definitions/types";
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
  artifact(
    definition: ArtifactDefinition,
    files: ArtifactFiles,
    entry?: Partial<ReportEntry>
  ): Promise<ArtifactVersion> {
    return postFeedArtifact(definition, files, entry);
  },
  log: feedLog,
  milestone(entry: ReportEntry): void {
    postFeedEntry("milestone", entry);
  },
  result(entry: ReportEntry): void {
    postFeedEntry("result", entry);
  },
});
