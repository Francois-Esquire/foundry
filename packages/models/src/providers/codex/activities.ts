import type { HarnessActivity } from "@foundry/core/agents";
import {
  type ActivityStatus,
  activityStatus,
  createNativeActivities,
  isTerminalStatus,
  stopUnavailable,
} from "../harness/native-activity";
import { record } from "../harness/payload";
import type { DriverRun } from "../harness/tool-report";

const CODEX_AGENT_STATUS: Record<string, ActivityStatus> = {
  completed: "complete",
  errored: "failed",
  interrupted: "waiting",
  notFound: "unknown",
  pendingInit: "waiting",
  running: "running",
  shutdown: "cancelled",
};

const CODEX_TURN_STATUS: Record<string, ActivityStatus> = {
  completed: "complete",
  failed: "failed",
  inProgress: "running",
  interrupted: "waiting",
};

const DEFAULT_CODEX_TITLE = "Codex subagent";
const MAX_TITLE_LENGTH = 120;
const CODEX_NO_ACTIVE_TURN_REASON =
  "Codex subagent has no active turn to interrupt.";
const CODEX_CLOSED_REASON = "Codex app-server connection is closed.";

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

  const publishCollabChild = async (
    child: string,
    state: Record<string, unknown>,
    context: {
      readonly derivedTitle: string | undefined;
      readonly parentId: string | undefined;
      readonly prompt: string | undefined;
    }
  ): Promise<boolean> => {
    const existing = ledger.get(child);
    const title = pickTitle(existing?.title, context.derivedTitle);
    const status = activityStatus(state.status, CODEX_AGENT_STATUS);
    const keepStop =
      state.status === "running" &&
      existing?.actions?.includes("stop") === true;
    await ledger.publish(child, {
      ...(keepStop ? {} : { actions: [] }),
      kind: "subagent",
      ...(context.parentId ? { parentId: context.parentId } : {}),
      ...(context.prompt ? { prompt: context.prompt } : {}),
      status,
      ...(keepStop || isTerminalStatus(status)
        ? {}
        : { stop: stopUnavailable(CODEX_NO_ACTIVE_TURN_REASON) }),
      ...(typeof state.message === "string" ? { summary: state.message } : {}),
      title,
    });
    return canObserveCodexChild(state.status);
  };

  return {
    close: () => ledger.close(CODEX_CLOSED_REASON),
    id: ledger.id,
    async item(item: Record<string, unknown>) {
      if (item.type !== "collabAgentToolCall") {
        return [];
      }
      const states = record(item.agentsStates);
      const receivers = Array.isArray(item.receiverThreadIds)
        ? item.receiverThreadIds
        : [];
      const children = new Set([...receivers, ...Object.keys(states)]);
      const parentId =
        item.tool === "spawnAgent" &&
        typeof item.senderThreadId === "string" &&
        ledger.has(item.senderThreadId)
          ? ledger.id(item.senderThreadId)
          : undefined;
      const prompt = nonEmpty(item.prompt);
      const derivedTitle =
        nonEmpty(item.description) ?? titleFromPrompt(prompt);
      const ids: string[] = [];
      for (const child of children) {
        if (typeof child !== "string") {
          continue;
        }
        if (
          await publishCollabChild(child, record(states[child]), {
            derivedTitle,
            parentId,
            prompt,
          })
        ) {
          ids.push(child);
        }
      }
      return ids;
    },
    setRun: ledger.setRun,
    taskId: ledger.taskId,
    async thread(threadId: string, thread: Record<string, unknown>) {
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
      await ledger.publish(threadId, {
        kind: "subagent",
        ...(promptChanged ? { prompt } : {}),
        ...(startedChanged ? { startedAt } : {}),
        title,
      });
    },
    async turn(
      threadId: string,
      turn: Record<string, unknown>,
      controllable = false
    ) {
      const existing = ledger.get(threadId);
      const status = activityStatus(turn.status, CODEX_TURN_STATUS);
      const canStop = controllable && turn.status === "inProgress";
      const turnStartedAt = epochMs(turn.startedAt);
      const startedAt =
        !authoritativeStart.has(threadId) && turnStartedAt !== undefined
          ? turnStartedAt
          : undefined;
      if (startedAt !== undefined) {
        authoritativeStart.add(threadId);
      }
      const endedAt = epochMs(turn.completedAt);
      const stop = codexTurnStop(canStop, status);
      const update: Partial<HarnessActivity> = {
        actions: canStop ? ["stop"] : [],
        kind: "subagent",
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(endedAt === undefined ? {} : { endedAt }),
        status,
        ...(stop === undefined ? {} : { stop }),
        title: existing?.title ?? DEFAULT_CODEX_TITLE,
      };
      await ledger.publish(threadId, update);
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
  if (isTerminalStatus(status)) {
    return undefined;
  }
  return stopUnavailable(CODEX_NO_ACTIVE_TURN_REASON);
}

function canObserveCodexChild(status: unknown): boolean {
  return (
    status === undefined || status === "running" || status === "pendingInit"
  );
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function titleFromPrompt(prompt: string | undefined): string | undefined {
  if (prompt === undefined) {
    return undefined;
  }
  const firstLine = prompt
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");
  if (firstLine === undefined) {
    return undefined;
  }
  return firstLine.length > MAX_TITLE_LENGTH
    ? `${firstLine.slice(0, MAX_TITLE_LENGTH - 1)}…`
    : firstLine;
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
