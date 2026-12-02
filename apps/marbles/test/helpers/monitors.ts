import { Workspaces } from "@foundry/workspaces";
import { directory } from "@foundry/workspaces/node";
import { git } from "@foundry/workspaces/node/git";
import type { Catalog } from "@foundry.sh/marbles/lib";
import { onTestFinished } from "vitest";
import { defaultWorkspaceTriggers } from "~/database/managed";
import type { LocalWorkspaces } from "~/host/workspaces";
import type { AutomationOwner } from "~/lib/automation";
import type { HostBindings } from "~/lib/definitions/bindings";
import type { Engine, EngineOptions } from "~/lib/engine";
import type { Launch } from "~/lib/runs/launch";
import type {
  Change,
  DetectorOptions,
  MonitorContext,
  MonitorHandler,
  MonitorHost,
  MonitorSpec,
} from "~/lib/schedule/monitor";
import { detector, handlerResponse } from "~/lib/schedule/monitor";
import type { TriggerStore } from "~/lib/schedule/store";
import { MemoryTriggerStore } from "~/lib/schedule/store";
import type { Schedule } from "~/lib/schedule/triggers";
import { createLog } from "~/lib/shared/log";
import {
  declared,
  startEngine,
  type TestEngineOptions,
  testEngine,
} from "./engine";
import { bindLaunch } from "./launch";

export const AUTOMATION_OWNER: AutomationOwner = {
  agentId: "worker",
  sessionId: "session-1",
  source: { definition: "work", path: ["work"], runId: "rn-owner" },
};

export interface AcceptedLaunch {
  readonly key: string;
  readonly launch: Launch;
}

export function recordingAcceptLaunch(): {
  readonly acceptLaunch: HostBindings["acceptLaunch"];
  readonly accepted: AcceptedLaunch[];
} {
  const accepted: AcceptedLaunch[] = [];
  const acceptLaunch: HostBindings["acceptLaunch"] = (key, launch) => {
    accepted.push({ key, launch });
    return Promise.resolve({
      id: `rn-accepted-${String(accepted.length)}`,
      result: Promise.resolve(undefined),
    });
  };
  return { accepted, acceptLaunch };
}

type HostedDetector = MonitorHost & {
  readonly catalogue: LocalWorkspaces;
  readonly triggers: TriggerStore;
} & Pick<EngineOptions, "root" | "state" | "workspaces">;

export function openMonitorHost(root: string, state?: string) {
  const lines: string[] = [];
  const log = createLog((_level, message) => lines.push(message));
  const { signal } = new AbortController();
  const catalogue = new Workspaces().extend(directory(), git());
  const stateOption = state === undefined ? {} : { state };
  const triggers =
    state === undefined
      ? new MemoryTriggerStore()
      : defaultWorkspaceTriggers(state, root, "test");
  const { acceptLaunch, accepted } = recordingAcceptLaunch();
  const host: HostedDetector = {
    acceptLaunch,
    catalogue,
    root,
    triggers,
    workspaces: catalogue,
    ...stateOption,
  };
  const bindingsEngine = testEngine({
    print: (line) => lines.push(line),
    root,
    workspaces: catalogue,
  });
  bindLaunch({
    ...bindingsEngine.bindings,
    host: {
      ...bindingsEngine.bindings.host,
      acceptLaunch,
      catalogue,
      triggers,
    },
  });
  onTestFinished(async () => {
    await bindingsEngine.dispose().catch(() => undefined);
    await triggers.close().catch(() => undefined);
    await catalogue.closeAll().catch(() => undefined);
  });
  const detect = (
    key: string,
    spec: MonitorSpec,
    handler: MonitorHandler,
    options: DetectorOptions = {}
  ) =>
    detector(key, spec, handlerResponse(key, handler), {
      host: () => host,
      log,
      signal,
      ...options,
    });
  return { accepted, detect, host, lines, log, signal };
}

export function monitorRecorder() {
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

export function scheduleOf(collected: Catalog, key: string): Schedule {
  const schedule = declared(collected).schedules.get(key);
  if (schedule === undefined) {
    throw new Error(`expected schedule "${key}"`);
  }
  return schedule;
}

export async function bootMonitorEngine(
  options: TestEngineOptions
): Promise<Engine> {
  const engine = await startEngine({
    print: () => undefined,
    ...options,
  });
  onTestFinished(async () => {
    await engine.dispose().catch(() => undefined);
  });
  return engine;
}
