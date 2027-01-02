import type { ScheduleStoreService } from "@foundry/scheduling/store";
import { makeMemoryScheduleStore } from "@foundry/scheduling/store/memory";
import { Effect } from "effect";
import { z } from "zod";
import { RecordsGate } from "~/lib/events/records-gate";
import {
  gatedScheduleStore,
  type MonitorState,
  monitorFailureSchema,
  monitorStateSchema,
  storedMonitorState,
  type TriggerStore,
} from "~/lib/schedule/store";
import { editJson, readStateJson, scopedFile } from "~/storage/state";

const checkpoints = z
  .record(
    z.string(),
    monitorStateSchema.extend({
      failure: monitorFailureSchema.optional().catch(undefined),
    })
  )
  .default({});

export function readMonitors(directory: string, scope: string) {
  return readStateJson(scopedFile(directory, "monitors", scope), checkpoints);
}

export function triggersAt(
  directory: string,
  scope: string,
  schedules?: () => Promise<ScheduleStoreService>,
  release?: () => Promise<void>
): TriggerStore {
  const path = scopedFile(directory, "monitors", scope);
  const gate = new RecordsGate("the trigger store is closed");
  let schedule: ScheduleStoreService | undefined;
  let closing: Promise<void> | undefined;
  const update = (
    key: string,
    change: (previous: MonitorState | undefined) => MonitorState | undefined
  ) =>
    gate.run(async () => {
      await editJson(path, checkpoints, (rows) => {
        const stored = Object.hasOwn(rows, key) ? rows[key] : undefined;
        const previous = stored
          ? storedMonitorState(key, stored as MonitorState)
          : undefined;
        const next = change(previous);
        if (next === previous) {
          return rows;
        }
        if (next) {
          return { ...rows, [key]: next };
        }
        const { [key]: _, ...rest } = rows;
        return rest;
      });
    });
  return {
    clearMonitorFailure: (key, stage) =>
      update(key, (row) => {
        if (
          !row?.failure ||
          (stage !== undefined && row.failure.stage !== stage)
        ) {
          return row;
        }
        const { failure, ...rest } = row;
        return rest;
      }),
    clearPendingLaunch: (key) =>
      update(key, (row) => {
        if (!row?.pending) {
          return row;
        }
        const { pending, ...rest } = row;
        return rest;
      }),
    close() {
      closing ??= gate.close().then(release);
      return closing;
    },
    forgetMonitor: (key) => update(key, () => undefined),
    monitorFailures: () =>
      gate.run(async () => {
        const rows = await readStateJson(path, checkpoints);
        return new Map(
          Object.entries(rows).flatMap(([key, state]) =>
            state.failure ? [[key, state.failure] as const] : []
          )
        );
      }),
    monitorState: (key) =>
      gate.run(async () => {
        const rows = await readStateJson(path, checkpoints);
        const row = Object.hasOwn(rows, key) ? rows[key] : undefined;
        return row && storedMonitorState(key, row as MonitorState);
      }),
    saveMonitorFailure: (key, failure) =>
      update(key, (row) => ({
        observed: {},
        ...row,
        failure: monitorFailureSchema.parse(failure),
      })),
    saveMonitorState: (key, state) =>
      update(key, () => storedMonitorState(key, state)),
    schedules: () =>
      gate.run(async () => {
        schedule ??= gatedScheduleStore(
          schedules
            ? await schedules()
            : Effect.runSync(makeMemoryScheduleStore),
          (call) => gate.run(call)
        );
        return schedule;
      }),
  };
}
