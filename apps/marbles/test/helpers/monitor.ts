import { Workspaces } from "@foundry/workspaces";
import { directory } from "@foundry/workspaces/node";
import { git } from "@foundry/workspaces/node/git";
import { defaultWorkspaceTriggers } from "~/database/managed";
import type { LocalWorkspaces } from "~/host/workspaces";
import type { EngineOptions } from "~/lib/engine";
import type {
  Change,
  DetectorOptions,
  Fetch,
  MonitorContext,
  MonitorHandler,
  MonitorHost,
  MonitorSpec,
  MonitorTarget,
} from "~/lib/schedule/monitor";
import { detector, handlerResponse } from "~/lib/schedule/monitor";
import type { TriggerStore } from "~/lib/schedule/store";
import { MemoryTriggerStore } from "~/lib/schedule/store";
import { createLog, type Log } from "~/lib/shared/log";
import { testEngine } from "./engine";
import { bindLaunch } from "./launch";

type HostedMonitor = MonitorHost & {
  readonly triggers: TriggerStore;
} & Pick<EngineOptions, "dataDir" | "root" | "workspaces">;

export function createMonitorHarness() {
  const catalogues: LocalWorkspaces[] = [];
  let hosted: HostedMonitor;
  let hostedLog: Log;
  let hostedSignal: AbortSignal;

  return {
    async cleanup() {
      await Promise.all(catalogues.splice(0).map((open) => open.closeAll()));
    },
    detectorIn(
      key: string,
      spec: MonitorSpec,
      handler: MonitorHandler | MonitorTarget,
      options: DetectorOptions = {}
    ) {
      return detector(key, spec, handlerResponse(key, handler), {
        host: () => hosted,
        log: hostedLog,
        signal: hostedSignal,
        ...options,
      });
    },
    get hosted() {
      return hosted;
    },
    hostIn(root: string, dataDir?: string) {
      const lines: string[] = [];
      const log = createLog((_level, message) => lines.push(message));
      const { signal } = new AbortController();
      const catalogue = new Workspaces().extend(directory(), git());
      catalogues.push(catalogue);
      const dataDirOption = dataDir === undefined ? {} : { dataDir };
      const triggers =
        dataDir === undefined
          ? new MemoryTriggerStore()
          : defaultWorkspaceTriggers(dataDir, root, "test");
      hosted = {
        catalogue,
        root,
        triggers,
        workspaces: catalogue,
        ...dataDirOption,
      };
      hostedLog = log;
      hostedSignal = signal;
      bindLaunch(
        testEngine({
          print: (line) => lines.push(line),
          root,
          triggers,
          workspaces: catalogue,
          ...dataDirOption,
        }).bindings
      );
      return { lines, log, signal };
    },
    get log() {
      return hostedLog;
    },
    get signal() {
      return hostedSignal;
    },
  };
}

export function recorder() {
  const changes: Change[] = [];
  const contexts: MonitorContext[] = [];
  return {
    changes,
    contexts,
    handler: (context: MonitorContext) => {
      changes.push(context.change);
      contexts.push(context);
      return Promise.resolve(changes.length);
    },
  };
}

export function stubFetch(replies: (() => Response)[]) {
  const calls: RequestInit[] = [];
  const fetchImpl: Fetch = (_, init) => {
    calls.push(init);
    const next = replies.shift();
    if (!next) {
      throw new Error("no reply queued");
    }
    return Promise.resolve(next());
  };
  return { calls, fetch: fetchImpl };
}

export const jsonReply =
  (value: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(value), { status });

export const httpSpec = (url = "https://example.test"): MonitorSpec => ({
  kind: "http",
  url,
});
