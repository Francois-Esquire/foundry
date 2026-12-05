import { canonicalizeJson } from "@foundry/lib/json";
import { trackCreatedDeclaration } from "~/authoring/runtime";
import type { AnyDefinition, LockedNode, StepFn } from "~/lib/definitions";
import { isLockedNode } from "~/lib/definitions";
import { MONITOR_META, SCHEDULE_META } from "~/lib/definitions/handles";
import type { MonitorRecord } from "~/lib/definitions/registry";
import { DEFAULT_EVERY, parseAt } from "~/lib/schedule/cadence";
import type {
  MonitorHandler,
  MonitorRequest,
  MonitorSpec,
} from "~/lib/schedule/monitor";
import type { CalendarSlot, Schedule, Trigger } from "~/lib/schedule/triggers";
import { sha256HexSync } from "~/lib/shared/hash";
import { jsonData } from "~/lib/shared/json-data";
import { step } from "./builder";

const KEY_SEPARATORS = /[^a-z0-9]+/g;
const KEY_TRIM = /^-+|-+$/g;
const KEY_MAX = 40;
const HTTP_SOURCE = /^https?:\/\//;
const WHITESPACE = /\s/;

function triggerSlug(text: string): string {
  const cleaned = text
    .toLowerCase()
    .replace(KEY_SEPARATORS, "-")
    .replace(KEY_TRIM, "")
    .slice(0, KEY_MAX)
    .replace(KEY_TRIM, "");
  return cleaned || "x";
}

export function scheduleKeyBase(workflow: string, input: unknown): string {
  return input === null
    ? triggerSlug(workflow)
    : `${triggerSlug(workflow)}-${sha256HexSync(canonicalizeJson(jsonData(input))).slice(0, 8)}`;
}

export interface ScheduleMeta {
  readonly callback?: boolean;
  readonly input: unknown;
  readonly target: AnyDefinition;
}

export interface MonitorMeta {
  readonly explicitKey: boolean;
}

export interface ScheduleBuilder {
  at(slot: CalendarSlot): Schedule;
  every(interval: string): Schedule;
}

export interface CallbackScheduleBuilder {
  at(slot: CalendarSlot): {
    do(handler: StepFn<Record<string, never>, unknown>): Schedule;
  };
  every(interval: string): {
    do(handler: StepFn<Record<string, never>, unknown>): Schedule;
  };
}

export function schedule(name: string): CallbackScheduleBuilder;
export function schedule(
  target: AnyDefinition | LockedNode | StepFn<Record<string, never>, unknown>
): ScheduleBuilder;
export function schedule(
  target:
    | string
    | StepFn<Record<string, never>, unknown>
    | AnyDefinition
    | LockedNode
): ScheduleBuilder | CallbackScheduleBuilder {
  if (typeof target === "string") {
    if (target.trim() === "") {
      throw new TypeError("schedule(): a name cannot be blank");
    }
    return {
      at: (slot) => ({
        do: (handler) =>
          scheduled(step(target).do(handler), null, parseAt(slot), true),
      }),
      every: (interval) => ({
        do: (handler) =>
          scheduled(step(target).do(handler), null, parseAt(interval), true),
      }),
    };
  }
  if (
    typeof target === "function" &&
    Reflect.get(target, "kind") !== "step" &&
    Reflect.get(target, "kind") !== "workflow"
  ) {
    const name = `schedule-${sha256HexSync(target.toString()).slice(0, 16)}`;
    const definition = step(name).do(target);
    return {
      at: (slot) => scheduled(definition, null, parseAt(slot), true),
      every: (interval) => scheduled(definition, null, parseAt(interval), true),
    };
  }
  const node = isLockedNode(target) ? target : undefined;
  if (node && node.children.length > 0) {
    throw new Error(
      "schedule(): a locked tree has children; wrap it in a named workflow first"
    );
  }
  const candidate: unknown = node ? node.definition : target;
  if (
    candidate === null ||
    candidate === undefined ||
    (typeof candidate !== "object" && typeof candidate !== "function")
  ) {
    throw new TypeError(
      "schedule(): expected a step, workflow, or locked node"
    );
  }
  const definition = candidate as AnyDefinition;
  if (definition.kind !== "step" && definition.kind !== "workflow") {
    throw new TypeError(
      "schedule(): expected a step, workflow, or locked node"
    );
  }
  const literal = node?.literal ?? {};
  const input = Object.keys(literal).length === 0 ? null : literal;
  const create = (trigger: Trigger) => scheduled(definition, input, trigger);
  return {
    at: (slot) => create(parseAt(slot)),
    every: (interval) => create(parseAt(interval)),
  };
}

function scheduled(
  definition: AnyDefinition,
  input: unknown,
  trigger: Trigger,
  callback = false
): Schedule {
  const workflow = definition.name ?? "";
  let label = "";
  if (workflow !== "") {
    label = input === null ? workflow : `${workflow} ${JSON.stringify(input)}`;
  }
  const record: Schedule = {
    input,
    key: workflow === "" ? "" : scheduleKeyBase(workflow, input),
    kind: "schedule",
    label,
    trigger,
    workflow,
  };
  Object.defineProperty(record, SCHEDULE_META, {
    value: {
      input,
      target: definition,
      ...(callback ? { callback: true } : {}),
    } satisfies ScheduleMeta,
  });
  const frozen = Object.freeze(record);
  trackCreatedDeclaration(frozen);
  return frozen;
}

export interface MonitorBuilder {
  do(handler: MonitorHandler): MonitorRecord;
  every(interval: string): MonitorBuilder;
  name(key: string): MonitorBuilder;
  request(init: MonitorRequest): MonitorBuilder;
  retries(count: number): MonitorBuilder;
  strict(): MonitorBuilder;
}

interface MonitorFields {
  readonly every: string;
  readonly key?: string;
  readonly request?: MonitorRequest;
  readonly retries?: number;
  readonly strict?: boolean;
}

export function monitor(source: string): MonitorBuilder {
  if (!source.trim()) {
    throw new Error("monitor(): a source is required");
  }
  const spec: MonitorSpec = HTTP_SOURCE.test(source)
    ? { kind: "http", url: source }
    : { glob: source, kind: "files" };
  const build = (fields: MonitorFields): MonitorBuilder => ({
    do(handler) {
      const trigger = parseAt(fields.every);
      const key =
        fields.key ??
        `${triggerSlug(source)}-${sha256HexSync(source).slice(0, 6)}`;
      const record: MonitorRecord = {
        handler,
        key,
        label: source,
        ...(fields.request === undefined ? {} : { request: fields.request }),
        ...(fields.retries === undefined ? {} : { retries: fields.retries }),
        source: spec,
        ...(fields.strict === undefined ? {} : { strict: fields.strict }),
        trigger,
      };
      Object.defineProperty(record, MONITOR_META, {
        value: { explicitKey: fields.key !== undefined } satisfies MonitorMeta,
      });
      const frozen = Object.freeze(record);
      trackCreatedDeclaration(frozen);
      return frozen;
    },
    every(interval) {
      parseAt(interval);
      return build({ ...fields, every: interval });
    },
    name(key) {
      if (typeof key !== "string" || !key.trim()) {
        throw new Error(`monitor("${source}").name(): a name cannot be blank`);
      }
      if (WHITESPACE.test(key)) {
        throw new Error(
          `monitor("${source}").name(${JSON.stringify(key)}): a name is one word, as \`marbles trigger <name>\` takes it`
        );
      }
      return build({ ...fields, key });
    },
    request(init) {
      if (spec.kind !== "http") {
        throw new Error(
          `monitor("${source}").request(): only an http or https source sends a request`
        );
      }
      return build({ ...fields, request: init });
    },
    retries(count) {
      if (!Number.isInteger(count) || count < 0) {
        throw new RangeError(
          `monitor("${source}").retries(): retries must be a non-negative integer`
        );
      }
      return build({ ...fields, retries: count });
    },
    strict() {
      if (spec.kind !== "http") {
        throw new Error(
          `monitor("${source}").strict(): only an http or https source can be strict`
        );
      }
      return build({ ...fields, strict: true });
    },
  });
  return build({ every: DEFAULT_EVERY });
}
