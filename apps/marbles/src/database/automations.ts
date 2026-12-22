import type { JsonValue } from "@foundry/lib/json";
import { nextDue, type Schedule } from "@foundry/scheduling";
import {
  schedulingCursors,
  schedulingOccurrences,
  schedulingSchedules,
} from "@foundry/scheduling/store/tables";
import { and, asc, eq } from "drizzle-orm";
import { asBusy } from "~/database/busy";
import type { StoreDatabase } from "~/database/types";
import type { AutomationRecord } from "~/lib/automation";
import type {
  AutomationStore,
  AutomationView,
  StoredAutomation,
} from "~/lib/automation/store";
import { storedAutomation } from "~/lib/automation/store";
import { AUTOMATION_MONITOR } from "~/lib/definitions/registry";
import { RecordsGate } from "~/lib/events/records-gate";
import { AUTOMATION_LINK_SOURCE, cadenceOf } from "~/lib/schedule";
import { parseAt } from "~/lib/schedule/cadence";
import { isRecord } from "~/lib/shared/json-data";

export interface DatabaseAutomationStoreOptions {
  readonly database: StoreDatabase;
  readonly scope: string;
}

export class DatabaseAutomationStore implements AutomationStore {
  readonly #database: StoreDatabase;
  readonly #scope: string;
  readonly #gate = new RecordsGate("the automation store is closed");

  constructor(options: DatabaseAutomationStoreOptions) {
    this.#database = options.database;
    this.#scope = options.scope;
  }

  close(): Promise<void> {
    return this.#gate.close();
  }

  edit<T>(work: (view: AutomationView) => Promise<T>): Promise<T> {
    return this.#call(() =>
      this.#database.transaction((transaction) =>
        work(automationsIn(transaction, this.#scope))
      )
    );
  }

  list(): Promise<readonly StoredAutomation[]> {
    return this.#call(() => automationsIn(this.#database, this.#scope).list());
  }

  put(record: AutomationRecord): Promise<void> {
    let entry: AutomationEntry;
    try {
      entry = entryOf(record, this.#scope);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#call(() =>
      this.#database.transaction((transaction) => putEntry(transaction, entry))
    );
  }

  remove(id: string): Promise<void> {
    return this.#call(() =>
      this.#database.transaction((transaction) =>
        automationsIn(transaction, this.#scope).remove(id)
      )
    );
  }

  #call<T>(call: () => Promise<T>): Promise<T> {
    return this.#gate.run(() => asBusy(call));
  }
}

type ScheduleRow = typeof schedulingSchedules.$inferSelect;

interface AutomationEntry {
  readonly cursor: typeof schedulingCursors.$inferInsert;
  readonly schedule: typeof schedulingSchedules.$inferInsert;
}

function automationsIn(database: StoreDatabase, scope: string): AutomationView {
  return {
    async list() {
      const rows = await database
        .select()
        .from(schedulingSchedules)
        .where(eq(schedulingSchedules.scope, scope))
        .orderBy(asc(schedulingSchedules.id));
      return rows
        .filter((row) => row.body.links?.source === AUTOMATION_LINK_SOURCE)
        .map((row) => ({ id: row.id, value: recordOf(row) }));
    },
    async put(record) {
      await putEntry(database, entryOf(record, scope));
    },
    async remove(id) {
      await database
        .delete(schedulingSchedules)
        .where(
          and(
            eq(schedulingSchedules.scope, scope),
            eq(schedulingSchedules.id, id)
          )
        );
      await database
        .delete(schedulingCursors)
        .where(
          and(
            eq(schedulingCursors.scope, scope),
            eq(schedulingCursors.scheduleId, id)
          )
        );
      await database
        .delete(schedulingOccurrences)
        .where(
          and(
            eq(schedulingOccurrences.scope, scope),
            eq(schedulingOccurrences.scheduleId, id)
          )
        );
    },
  };
}

async function putEntry(database: StoreDatabase, entry: AutomationEntry) {
  await database
    .insert(schedulingSchedules)
    .values(entry.schedule)
    .onConflictDoUpdate({
      set: { body: entry.schedule.body },
      target: [schedulingSchedules.scope, schedulingSchedules.id],
    });
  await database
    .insert(schedulingCursors)
    .values(entry.cursor)
    .onConflictDoNothing();
}

function entryOf(record: AutomationRecord, scope: string): AutomationEntry {
  const copy = storedAutomation(record);
  const parsedCreatedAt = Date.parse(copy.createdAt);
  const createdAt = Number.isFinite(parsedCreatedAt)
    ? parsedCreatedAt
    : Date.now();
  const cadence = cadenceOf(parseAt(copy.at));
  const automation: Record<string, JsonValue> = {
    at: copy.at as JsonValue,
    ...(copy.input === undefined ? {} : { input: copy.input as JsonValue }),
    ...(copy.source === undefined ? {} : { source: copy.source as JsonValue }),
    version: copy.version,
    workflow: copy.workflow,
  };
  const body: Schedule = {
    cadence,
    createdAt,
    id: copy.id,
    links: {
      agentId: copy.owner.agentId,
      runId: copy.owner.source.runId,
      sessionId: copy.owner.sessionId,
      source: AUTOMATION_LINK_SOURCE,
      tags: {
        definition: copy.owner.source.definition,
        key: copy.key,
        path: JSON.stringify(copy.owner.source.path),
      },
    },
    misfire: "run-once",
    overlap: "skip",
    state: copy.enabled ? "active" : "paused",
    target: {
      handler: { name: copy.source ? AUTOMATION_MONITOR : copy.workflow },
      input: {
        automation,
        input: copy.source
          ? { id: copy.id }
          : ((copy.input ?? null) as JsonValue),
        kind: copy.source ? "monitor" : "schedule",
        label: copy.key,
      },
    },
  };
  const nextDueAt = nextDue(cadence, createdAt);
  return {
    cursor: {
      body: { nextDueAt, scheduleId: copy.id },
      nextDueAt,
      scheduleId: copy.id,
      scope,
    },
    schedule: { body, id: copy.id, scope },
  };
}

function recordOf(row: ScheduleRow): unknown {
  const { body } = row;
  const { links } = body;
  const tags = links?.tags;
  const targetInput = isRecord(body.target.input)
    ? body.target.input
    : undefined;
  const automation =
    targetInput !== undefined && isRecord(targetInput.automation)
      ? targetInput.automation
      : undefined;
  return {
    at: automation?.at,
    createdAt: Number.isFinite(body.createdAt)
      ? new Date(body.createdAt).toISOString()
      : undefined,
    enabled: body.state === "active",
    id: body.id,
    ...(automation !== undefined && Object.hasOwn(automation, "input")
      ? { input: automation.input }
      : {}),
    key: tags?.key,
    owner: {
      agentId: links?.agentId,
      sessionId: links?.sessionId,
      source: {
        definition: tags?.definition,
        path: parsedPath(tags?.path),
        runId: links?.runId,
      },
    },
    ...(automation !== undefined && Object.hasOwn(automation, "source")
      ? { source: automation.source }
      : {}),
    version: automation?.version,
    workflow: automation?.workflow,
  };
}

function parsedPath(text: string | undefined): unknown {
  if (text === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
