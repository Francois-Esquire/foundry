import {
  canStopHarnessActivity,
  type HarnessActivity,
  isActivityActiveStatus,
  isActivityTerminalStatus,
  stopUnavailable,
} from "@foundry/core/agents";
import {
  type ActivityStatus,
  activityStatus,
  createNativeActivities,
  type NativeActivityUpdate,
} from "../harness/native-activity";
import { nonEmpty, record } from "../harness/payload";
import type { DriverRun } from "../harness/tool-report";

type CodexCollabAgentTool =
  | "spawnAgent"
  | "sendInput"
  | "resumeAgent"
  | "wait"
  | "closeAgent"
  | "sendMessage"
  | "followupTask"
  | "interruptAgent"
  | "listAgents";

type CodexCollabAgentStatus =
  | "pendingInit"
  | "running"
  | "interrupted"
  | "completed"
  | "errored"
  | "shutdown"
  | "notFound";

interface CodexCollabAgentState {
  readonly message?: string | null;
  readonly status?: CodexCollabAgentStatus;
}

interface CodexCollabAgentToolCallItem {
  readonly agentsStates?: Readonly<
    Record<string, CodexCollabAgentState | undefined>
  >;
  readonly id?: string;
  readonly prompt?: string | null;
  readonly receiverThreadIds?: readonly unknown[];
  readonly senderThreadId?: string;
  readonly status?: "inProgress" | "completed" | "failed" | "interrupted";
  readonly tool?: CodexCollabAgentTool;
  readonly type: "collabAgentToolCall";
}

interface CodexThreadMetadata {
  readonly agentNickname?: string | null;
  readonly agentRole?: string | null;
  readonly createdAt?: number;
  readonly id?: string;
  readonly name?: string | null;
  readonly preview?: string;
}

interface CodexTurnPayload {
  readonly completedAt?: number | null;
  readonly id?: string;
  readonly startedAt?: number | null;
  readonly status?: "completed" | "interrupted" | "failed" | "inProgress";
}

const CODEX_AGENT_STATUS: Record<CodexCollabAgentStatus, ActivityStatus> = {
  completed: "complete",
  errored: "failed",
  interrupted: "waiting",
  notFound: "unknown",
  pendingInit: "waiting",
  running: "running",
  shutdown: "cancelled",
};

const CODEX_TURN_STATUS: Record<
  NonNullable<CodexTurnPayload["status"]>,
  ActivityStatus
> = {
  completed: "complete",
  failed: "failed",
  inProgress: "running",
  interrupted: "waiting",
};

const DEFAULT_CODEX_TITLE = "Codex subagent";
const CODEX_NO_ACTIVE_TURN_REASON =
  "Codex subagent has no active turn to interrupt.";
const CODEX_CLOSED_REASON = "Codex app-server connection is closed.";

let codexOrderSequence = 0;

export function createCodexActivities(
  initialRun: DriverRun,
  clock: () => number = Date.now
) {
  const ledger = createNativeActivities(
    initialRun,
    initialRun.sessionId,
    clock
  );
  const authoritativeStart = new Set<string>();
  const collabItemOrders = new Map<string, Map<string, string>>();
  const threadOrders = new Map<string, string>();
  const turnOrders = new Map<string, Map<string, string>>();

  const allocateOrder = (): string => {
    codexOrderSequence += 1;
    const timestamp = String(Math.max(0, Math.round(clock()))).padStart(
      16,
      "0"
    );
    return `${timestamp}:${String(codexOrderSequence).padStart(8, "0")}`;
  };

  const currentOrder = (threadId: string): string => {
    let order = threadOrders.get(threadId);
    if (order === undefined) {
      order = allocateOrder();
      threadOrders.set(threadId, order);
    }
    return order;
  };

  const resolveTurnOrder = (
    threadId: string,
    turnId: string | undefined,
    existing: HarnessActivity | undefined,
    status: ActivityStatus
  ): { readonly executionOrder: string; readonly reopening: boolean } => {
    let childTurns = turnOrders.get(threadId);
    const knownOrder =
      turnId === undefined ? undefined : childTurns?.get(turnId);
    if (knownOrder !== undefined) {
      return { executionOrder: knownOrder, reopening: false };
    }
    const reopening =
      existing !== undefined &&
      isActivityTerminalStatus(existing.status) &&
      isActivityActiveStatus(status);
    const executionOrder = reopening ? allocateOrder() : currentOrder(threadId);
    if (reopening) {
      threadOrders.set(threadId, executionOrder);
    }
    if (turnId !== undefined) {
      if (childTurns === undefined) {
        childTurns = new Map();
        turnOrders.set(threadId, childTurns);
      }
      childTurns.set(turnId, executionOrder);
    }
    return { executionOrder, reopening };
  };

  const resolveCollabOrder = (
    itemId: string | undefined,
    tool: CodexCollabAgentTool | undefined,
    child: string,
    existing: HarnessActivity | undefined,
    status: ActivityStatus
  ): string => {
    let itemChildren =
      itemId === undefined ? undefined : collabItemOrders.get(itemId);
    const knownOrder = itemChildren?.get(child);
    if (knownOrder !== undefined) {
      return knownOrder;
    }
    const reopening =
      isCodexCollabResumeTool(tool) &&
      existing !== undefined &&
      isActivityTerminalStatus(existing.status) &&
      isActivityActiveStatus(status);
    const executionOrder = reopening ? allocateOrder() : currentOrder(child);
    if (reopening) {
      threadOrders.set(child, executionOrder);
    }
    if (itemId !== undefined) {
      if (itemChildren === undefined) {
        itemChildren = new Map();
        collabItemOrders.set(itemId, itemChildren);
      }
      itemChildren.set(child, executionOrder);
    }
    return executionOrder;
  };

  const publishCollabChild = async (
    child: string,
    state: CodexCollabAgentState,
    context: {
      readonly derivedTitle: string | undefined;
      readonly itemId: string | undefined;
      readonly parentId: string | undefined;
      readonly prompt: string | undefined;
      readonly tool: CodexCollabAgentTool | undefined;
    }
  ): Promise<boolean> => {
    const existing = ledger.get(child);
    const title = pickTitle(existing?.title, context.derivedTitle);
    const status = activityStatus(state.status, CODEX_AGENT_STATUS);
    const executionOrder = resolveCollabOrder(
      context.itemId,
      context.tool,
      child,
      existing,
      status
    );
    const keepStop =
      state.status === "running" && canStopHarnessActivity(existing);
    await ledger.publish(
      child,
      {
        kind: "subagent",
        ...(context.parentId ? { parentId: context.parentId } : {}),
        ...(context.prompt ? { prompt: context.prompt } : {}),
        status,
        ...(keepStop || isActivityTerminalStatus(status)
          ? {}
          : { stop: stopUnavailable(CODEX_NO_ACTIVE_TURN_REASON) }),
        ...(typeof state.message === "string"
          ? { summary: state.message }
          : {}),
        title,
      },
      { executionOrder }
    );
    return canObserveCodexChild(state.status);
  };

  return {
    close: () => ledger.close(CODEX_CLOSED_REASON),
    id: ledger.id,
    async item(rawItem: Record<string, unknown>) {
      if (rawItem.type !== "collabAgentToolCall") {
        return [];
      }
      const item = rawItem as unknown as CodexCollabAgentToolCallItem;
      const itemId = nonEmpty(item.id);
      const states = record(item.agentsStates) as Record<
        string,
        CodexCollabAgentState | undefined
      >;
      const receivers = Array.isArray(item.receiverThreadIds)
        ? item.receiverThreadIds
        : [];
      const children = new Set([...receivers, ...Object.keys(states)]);
      const isSpawn = item.tool === "spawnAgent";
      const parentId =
        isSpawn &&
        typeof item.senderThreadId === "string" &&
        ledger.has(item.senderThreadId)
          ? ledger.id(item.senderThreadId)
          : undefined;
      const prompt = isSpawn ? nonEmpty(item.prompt) : undefined;
      const derivedTitle = titleFromPrompt(prompt);
      const ids: string[] = [];
      for (const child of children) {
        if (typeof child !== "string") {
          continue;
        }
        if (
          await publishCollabChild(
            child,
            record(states[child]) as CodexCollabAgentState,
            {
              derivedTitle,
              itemId,
              parentId,
              prompt,
              tool: item.tool,
            }
          )
        ) {
          ids.push(child);
        }
      }
      return ids;
    },
    setRun: ledger.setRun,
    taskId: ledger.taskId,
    async thread(threadId: string, rawThread: Record<string, unknown>) {
      const thread = rawThread as CodexThreadMetadata;
      const existing = ledger.get(threadId);
      const explicitName = nonEmpty(thread.name);
      const prompt = nonEmpty(thread.preview);
      const fallbackTitle =
        titleFromPrompt(prompt) ??
        nonEmpty(thread.agentRole) ??
        nonEmpty(thread.agentNickname);
      const startedAt = epochMs(thread.createdAt);
      const title = explicitName ?? pickTitle(existing?.title, fallbackTitle);
      const titleChanged = existing !== undefined && title !== existing.title;
      const promptChanged =
        prompt !== undefined &&
        (existing?.prompt === undefined || explicitName !== undefined);
      const startedChanged =
        startedAt !== undefined &&
        (!authoritativeStart.has(threadId) ||
          existing?.startedAt !== startedAt);
      if (!(titleChanged || promptChanged || startedChanged)) {
        return;
      }
      if (startedAt !== undefined) {
        authoritativeStart.add(threadId);
      }
      await ledger.publish(
        threadId,
        {
          kind: "subagent",
          ...(promptChanged ? { prompt } : {}),
          ...(startedChanged ? { startedAt } : {}),
          title,
        },
        { executionOrder: currentOrder(threadId) }
      );
    },
    async turn(
      threadId: string,
      rawTurn: Record<string, unknown>,
      controllable = false
    ) {
      const turn = rawTurn as CodexTurnPayload;
      const existing = ledger.get(threadId);
      const status = activityStatus(turn.status, CODEX_TURN_STATUS);
      const { executionOrder, reopening } = resolveTurnOrder(
        threadId,
        nonEmpty(turn.id),
        existing,
        status
      );
      const canStop = controllable && turn.status === "inProgress";
      const turnStartedAt = epochMs(turn.startedAt);
      const startedAt =
        (reopening || !authoritativeStart.has(threadId)) &&
        turnStartedAt !== undefined
          ? turnStartedAt
          : undefined;
      if (startedAt !== undefined) {
        authoritativeStart.add(threadId);
      }
      const endedAt = epochMs(turn.completedAt);
      const stop = codexTurnStop(canStop, status);
      const update: NativeActivityUpdate = {
        kind: "subagent",
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(endedAt === undefined ? {} : { endedAt }),
        status,
        ...(stop === undefined ? {} : { stop }),
        title: existing?.title ?? DEFAULT_CODEX_TITLE,
      };
      await ledger.publish(threadId, update, { executionOrder });
    },
  };
}

function codexTurnStop(
  canStop: boolean,
  status: ActivityStatus
): HarnessActivity["stop"] {
  if (canStop) {
    return { available: true };
  }
  if (isActivityTerminalStatus(status)) {
    return undefined;
  }
  return stopUnavailable(CODEX_NO_ACTIVE_TURN_REASON);
}

function isCodexCollabResumeTool(
  tool: CodexCollabAgentTool | undefined
): boolean {
  return (
    tool === "resumeAgent" ||
    tool === "sendInput" ||
    tool === "followupTask" ||
    tool === "sendMessage"
  );
}

function canObserveCodexChild(status: unknown): boolean {
  return (
    status === undefined || status === "running" || status === "pendingInit"
  );
}

function titleFromPrompt(prompt: string | undefined): string | undefined {
  if (prompt === undefined) {
    return undefined;
  }
  return prompt
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");
}

function pickTitle(
  existing: string | undefined,
  candidate: string | undefined
): string {
  if (
    candidate !== undefined &&
    (existing === undefined || existing === DEFAULT_CODEX_TITLE)
  ) {
    return candidate;
  }
  return existing ?? candidate ?? DEFAULT_CODEX_TITLE;
}

function epochMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return value < 1_000_000_000_000
    ? Math.round(value * 1000)
    : Math.round(value);
}
