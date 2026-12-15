import { createMemoryAuthorization } from "@foundry/agents/authorization";
import {
  type DriverSessionSettings,
  type HarnessPermissionProfile,
  type HarnessPermissionRequest,
  type HarnessPermissionResult,
  type HarnessTurnDriver,
  reduceHarnessActivities,
  type StreamPart,
} from "@foundry/agents/harness";
import type { SessionMessage } from "@foundry/agents/session";
import type { SessionStore, SessionStoreWrite } from "@foundry/agents/store";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { textDelta } from "../helpers/stream-parts";

export type RunOptions = Parameters<HarnessTurnDriver["run"]>[0];
export type Script = (
  options: RunOptions
) => Promise<readonly StreamPart[]> | readonly StreamPart[];

const done: Script = () => [textDelta("done")];

export function nativeDriver(
  scripts: Script[] = [],
  extra: Partial<HarnessTurnDriver> = {}
) {
  const received: RunOptions[] = [];
  const driver: HarnessTurnDriver = {
    capabilities: {
      enforcesApprovalHook: true,
      interruption: true,
      steering: false,
    },
    id: "native",
    async run(options) {
      received.push(options);
      const scripted = (scripts.shift() ?? done)(options);
      const parts = Array.isArray(scripted) ? scripted : await scripted;
      return {
        async *[Symbol.asyncIterator]() {
          yield* parts;
        },
      };
    },
    ...extra,
  };
  return { driver, received };
}

export const profile = (
  overrides: Partial<HarnessPermissionProfile> = {}
): HarnessPermissionProfile => ({
  allowedTools: [],
  disallowedTools: [],
  maxSteps: 10,
  mode: "scheduled",
  unresolved: "deny",
  ...overrides,
});

export const driverSettings = (
  overrides: Partial<DriverSessionSettings> = {}
): DriverSessionSettings => ({
  agentId: "coder",
  authorization: createMemoryAuthorization(),
  model: { harness: "native", id: "model" },
  profile: profile(),
  sessionId: "session",
  store: new MemorySessionStore(),
  ...overrides,
});

export const partsOf = async (store: SessionStore, sessionId: string) =>
  (await store.listMessages(sessionId)).flatMap((message) => message.parts);

export const activitiesOf = async (store: SessionStore, sessionId: string) =>
  reduceHarnessActivities(await store.listMessages(sessionId));

export const bash = (
  command: string,
  toolCallId: string,
  overrides: Partial<HarnessPermissionRequest> = {}
): HarnessPermissionRequest => ({
  input: { command },
  sessionId: "session",
  signal: new AbortController().signal,
  toolCallId,
  toolName: "Bash",
  ...overrides,
});

export const forever = () => new Promise<never>(() => undefined);

export function releasePermit(result: HarnessPermissionResult) {
  if (result.behavior === "allow") {
    result.release?.();
  }
  return result;
}

export function withStoreFaults(
  inner: SessionStore,
  hooks: {
    readonly afterListActiveMessages?: (
      sessionId: string,
      messages: SessionMessage[]
    ) => void | Promise<void>;
    readonly beforeCommit?: (write: SessionStoreWrite) => void | Promise<void>;
    readonly transaction?: SessionStore["transaction"];
  }
): SessionStore {
  const wrap = (target: SessionStore): SessionStore => {
    const { getMessages, listActiveMessages, listMessagesPage, transaction } =
      target;
    return {
      commit: async (write) => {
        await hooks.beforeCommit?.(write);
        await target.commit(write);
      },
      getMessage: (id) => target.getMessage(id),
      getSession: (id) => target.getSession(id),
      listMessages: (id) => target.listMessages(id),
      ...(getMessages && {
        getMessages: (ids) => getMessages.call(target, ids),
      }),
      ...(listActiveMessages && {
        listActiveMessages: async (id) => {
          const messages = await listActiveMessages.call(target, id);
          await hooks.afterListActiveMessages?.(id, messages);
          return messages;
        },
      }),
      ...(listMessagesPage && {
        listMessagesPage: (id, q) => listMessagesPage.call(target, id, q),
      }),
      ...(hooks.transaction && { transaction: hooks.transaction }),
      ...(!hooks.transaction &&
        transaction && {
          transaction: <T>(work: (view: SessionStore) => Promise<T>) =>
            transaction.call(target, (view) => work(wrap(view))) as Promise<T>,
        }),
    };
  };
  return wrap(inner);
}
