import { AsyncIteratorClass } from "@orpc/server";
import type { ModuleAppEvent, ModuleDetails } from "~/shared/modules";
import type { ModuleBuilds } from "./builds/controller";
import type { ModuleLibrary } from "./library";
import type { ModuleSessions } from "./runtime/controller";

export function openModuleApp(
  library: Pick<ModuleLibrary, "details">,
  builds: Pick<ModuleBuilds, "watch">,
  sessions: Pick<ModuleSessions, "watch">,
  id: string,
  signal?: AbortSignal,
  release?: string
): AsyncIteratorClass<ModuleAppEvent, void> {
  const cancel = new AbortController();
  const lifetime = AbortSignal.any([
    cancel.signal,
    ...(signal ? [signal] : []),
  ]);
  async function* launch(): AsyncGenerator<ModuleAppEvent, void> {
    try {
      const details = await library.details(id);
      if (!details) {
        throw new Error("Module not found");
      }
      let contentId = releaseToStart(details, release);
      if (!contentId) {
        contentId = yield* buildFirstRelease(library, builds, id, lifetime);
      }
      lifetime.throwIfAborted();
      yield { phase: "starting" };
      for await (const app of sessions.watch(id, contentId, lifetime)) {
        yield app.restarting
          ? { phase: "restarting" }
          : { app, phase: "ready" };
      }
    } catch (error) {
      if (!lifetime.aborted) {
        yield {
          message:
            error instanceof Error ? error.message : "Module could not open",
          phase: "failed",
        };
      }
    }
  }
  const iterator = launch();
  return new AsyncIteratorClass<ModuleAppEvent, void>(
    () => iterator.next(),
    async () => {
      cancel.abort();
      await iterator.return(undefined);
    }
  );
}

function releaseToStart(
  details: Pick<ModuleDetails, "releases">,
  release: string | undefined
): string | undefined {
  if (release === undefined) {
    return details.releases[0]?.contentId;
  }
  if (!details.releases.some((version) => version.contentId === release)) {
    throw new Error(
      "That editor's release is no longer available. Open the file again."
    );
  }
  return release;
}

async function* buildFirstRelease(
  library: Pick<ModuleLibrary, "details">,
  builds: Pick<ModuleBuilds, "watch">,
  id: string,
  signal: AbortSignal
): AsyncGenerator<ModuleAppEvent, string> {
  const details = await library.details(id);
  if (!details?.binding) {
    throw new Error("This module has no runnable release or source");
  }
  for await (const event of builds.watch(
    id,
    "0.1.0",
    details.binding,
    signal
  )) {
    if (event.phase === "failed") {
      throw new Error(event.message);
    }
    if (event.phase === "complete") {
      return event.release.contentId;
    }
    yield { phase: "building", step: event.phase };
  }
  throw new Error("Module build did not produce a release");
}
