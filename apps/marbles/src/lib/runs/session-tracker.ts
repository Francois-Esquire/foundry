import type { SessionActivity as AgentSessionActivity } from "@foundry/agents/harness";
import type { SessionMessage, SessionUsage } from "@foundry/agents/session";
import type { Output } from "ai";
import type { AgentLike, SessionRef } from "~/lib/definitions/types";
import type { Ledger } from "~/lib/runs/ledger";
import type { RecordedUsageFact } from "~/lib/usage";

export type SessionActivity = AgentSessionActivity | "waiting";

export interface TokenStats {
  readonly cachedInput: number;
  readonly cacheWrite: number;
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly total: number;
}

export interface SessionStats {
  readonly costUsd?: number;
  readonly durationMs: number;
  readonly tokens: TokenStats;
  readonly turns: number;
}

export type TrackedSessionKind = "session" | "turn" | "delegated";

export interface TrackedSession {
  readonly agentId: string;
  readonly createdAt: number;
  readonly id: string;
  readonly kind: TrackedSessionKind;
  readonly model?: string;
  readonly parentSessionId?: string;
  readonly provider?: string;
  readonly ref: SessionRef;
  readonly stats: SessionStats;
  readonly status: SessionActivity;
  readonly stepPath: readonly string[];
  readonly updatedAt: number;
}

export interface SessionCollection {
  active(): readonly TrackedSession[];
  byAgent(target: AgentLike<Output.Output> | string): readonly TrackedSession[];
  get(sessionId: string): TrackedSession | undefined;
  list(): readonly TrackedSession[];
}

export interface RunStats {
  readonly agents: {
    readonly count: number;
    readonly ids: readonly string[];
  };
  readonly costUsd?: number;
  readonly durationMs: number;
  readonly sessions: {
    readonly closed: number;
    readonly idle: number;
    readonly running: number;
    readonly total: number;
    readonly waiting: number;
  };
  readonly tokens: TokenStats;
  readonly turns: number;
}

interface RegisterSessionInput {
  readonly agentId: string;
  readonly id: string;
  readonly kind: TrackedSessionKind;
  readonly model?: string;
  readonly parentSessionId?: string;
  readonly provider?: string;
  readonly ref: SessionRef;
  readonly stepPath: readonly string[];
}

export interface TurnStatsDelta {
  readonly costUsd?: number;
  readonly durationMs: number;
  readonly tokens?: Partial<TokenStats>;
}

export interface SessionTracker extends SessionCollection {
  recordTurn(sessionId: string, delta: TurnStatsDelta): void;
  register(input: RegisterSessionInput): TrackedSession;
  setStatus(sessionId: string, status: SessionActivity): void;
  stats(): RunStats;
}

function emptyTokenStats(): TokenStats {
  return {
    cachedInput: 0,
    cacheWrite: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    total: 0,
  };
}

export function emptySessionStats(): SessionStats {
  return {
    durationMs: 0,
    tokens: emptyTokenStats(),
    turns: 0,
  };
}

export function emptyRunStats(): RunStats {
  return {
    agents: { count: 0, ids: [] },
    durationMs: 0,
    sessions: { closed: 0, idle: 0, running: 0, total: 0, waiting: 0 },
    tokens: emptyTokenStats(),
    turns: 0,
  };
}

function costUsdOf(fact: RecordedUsageFact | undefined): number | undefined {
  if (fact === undefined) {
    return undefined;
  }
  const { cost } = fact;
  if (
    (cost.kind === "estimated" || cost.kind === "reported") &&
    cost.currency === "USD"
  ) {
    return cost.amount;
  }
  return undefined;
}

function tokensDeltaOf(
  fact: RecordedUsageFact | undefined,
  effectiveUsage: SessionUsage | undefined
): Partial<TokenStats> | undefined {
  if (fact?.tokens !== undefined) {
    return fact.tokens;
  }
  if (effectiveUsage === undefined) {
    return undefined;
  }
  return {
    cachedInput: effectiveUsage.cachedInputTokens ?? 0,
    cacheWrite: effectiveUsage.cacheWriteTokens ?? 0,
    input: effectiveUsage.inputTokens,
    output: effectiveUsage.outputTokens,
    reasoning: effectiveUsage.reasoningTokens ?? 0,
    total:
      effectiveUsage.totalTokens ||
      effectiveUsage.inputTokens + effectiveUsage.outputTokens,
  };
}

export function turnDeltaOf(
  message: SessionMessage,
  usage: SessionUsage | undefined,
  fact: RecordedUsageFact | undefined
): TurnStatsDelta {
  const effectiveUsage = message.metadata?.usage ?? usage;
  const durationMs =
    fact?.durationMs ?? message.metadata?.timing?.durationMs ?? 0;
  const costUsd = costUsdOf(fact);
  const tokens = tokensDeltaOf(fact, effectiveUsage);
  return {
    ...(costUsd === undefined ? {} : { costUsd }),
    durationMs,
    ...(tokens === undefined ? {} : { tokens }),
  };
}

export function addTurnStats(
  current: SessionStats,
  delta: TurnStatsDelta
): SessionStats {
  const costUsd =
    delta.costUsd === undefined
      ? current.costUsd
      : (current.costUsd ?? 0) + delta.costUsd;
  const input = current.tokens.input + (delta.tokens?.input ?? 0);
  const output = current.tokens.output + (delta.tokens?.output ?? 0);
  const cachedInput =
    current.tokens.cachedInput + (delta.tokens?.cachedInput ?? 0);
  const cacheWrite =
    current.tokens.cacheWrite + (delta.tokens?.cacheWrite ?? 0);
  const reasoning = current.tokens.reasoning + (delta.tokens?.reasoning ?? 0);
  const total =
    current.tokens.total +
    (delta.tokens?.total ??
      (delta.tokens?.input ?? 0) + (delta.tokens?.output ?? 0));
  return {
    ...(costUsd === undefined ? {} : { costUsd }),
    durationMs: current.durationMs + Math.max(0, delta.durationMs),
    tokens: { cachedInput, cacheWrite, input, output, reasoning, total },
    turns: current.turns + 1,
  };
}

function cloneStats(stats: SessionStats): SessionStats {
  return {
    ...(stats.costUsd === undefined ? {} : { costUsd: stats.costUsd }),
    durationMs: stats.durationMs,
    tokens: { ...stats.tokens },
    turns: stats.turns,
  };
}

function cloneSession(entry: TrackedSession): TrackedSession {
  return {
    agentId: entry.agentId,
    createdAt: entry.createdAt,
    id: entry.id,
    kind: entry.kind,
    ...(entry.model === undefined ? {} : { model: entry.model }),
    ...(entry.parentSessionId === undefined
      ? {}
      : { parentSessionId: entry.parentSessionId }),
    ...(entry.provider === undefined ? {} : { provider: entry.provider }),
    ref: structuredClone(entry.ref),
    stats: cloneStats(entry.stats),
    status: entry.status,
    stepPath: [...entry.stepPath],
    updatedAt: entry.updatedAt,
  };
}

function normalizeRestored(entry: TrackedSession): TrackedSession {
  const status: SessionActivity = entry.status === "closed" ? "closed" : "idle";
  return cloneSession({ ...entry, status });
}

function aggregateStats(entries: readonly TrackedSession[]): RunStats {
  const agentIds = new Set<string>();
  let closed = 0;
  let idle = 0;
  let running = 0;
  let waiting = 0;
  let turns = 0;
  let durationMs = 0;
  let costUsd: number | undefined;
  let cachedInput = 0;
  let cacheWrite = 0;
  let input = 0;
  let output = 0;
  let reasoning = 0;
  let total = 0;

  for (const entry of entries) {
    agentIds.add(entry.agentId);
    if (entry.status === "running") {
      running += 1;
    } else if (entry.status === "waiting") {
      waiting += 1;
    } else if (entry.status === "closed") {
      closed += 1;
    } else {
      idle += 1;
    }
    turns += entry.stats.turns;
    durationMs += entry.stats.durationMs;
    if (entry.stats.costUsd !== undefined) {
      costUsd = (costUsd ?? 0) + entry.stats.costUsd;
    }
    cachedInput += entry.stats.tokens.cachedInput;
    cacheWrite += entry.stats.tokens.cacheWrite;
    input += entry.stats.tokens.input;
    output += entry.stats.tokens.output;
    reasoning += entry.stats.tokens.reasoning;
    total += entry.stats.tokens.total;
  }

  const ids = [...agentIds];
  return {
    agents: { count: ids.length, ids },
    ...(costUsd === undefined ? {} : { costUsd }),
    durationMs,
    sessions: {
      closed,
      idle,
      running,
      total: entries.length,
      waiting,
    },
    tokens: { cachedInput, cacheWrite, input, output, reasoning, total },
    turns,
  };
}

export interface CreateSessionTrackerOptions {
  readonly ledger: Ledger;
  readonly ledgerKey: string;
  readonly parent?: SessionTracker;
}

export function createSessionTracker({
  ledger,
  ledgerKey,
  parent,
}: CreateSessionTrackerOptions): SessionTracker {
  const existing = ledger.get<readonly TrackedSession[]>(ledgerKey);
  const entries = new Map<string, TrackedSession>();
  if (Array.isArray(existing)) {
    for (const item of existing) {
      entries.set(item.id, normalizeRestored(item));
    }
  }

  const persist = (): void => {
    ledger.set(ledgerKey, [...entries.values()].map(cloneSession));
  };

  return {
    active() {
      return [...entries.values()]
        .filter(
          (entry) => entry.status === "running" || entry.status === "waiting"
        )
        .map(cloneSession);
    },
    byAgent(target) {
      const id = typeof target === "string" ? target : target.id;
      return [...entries.values()]
        .filter((entry) => entry.agentId === id)
        .map(cloneSession);
    },
    get(sessionId) {
      const found = entries.get(sessionId);
      return found === undefined ? undefined : cloneSession(found);
    },
    list() {
      return [...entries.values()].map(cloneSession);
    },
    recordTurn(sessionId, delta) {
      const current = entries.get(sessionId);
      if (current !== undefined) {
        entries.set(sessionId, {
          ...current,
          stats: addTurnStats(current.stats, delta),
          updatedAt: Date.now(),
        });
        persist();
      }
      parent?.recordTurn(sessionId, delta);
    },
    register(input) {
      const now = Date.now();
      const prior = entries.get(input.id);
      const next: TrackedSession =
        prior === undefined
          ? {
              agentId: input.agentId,
              createdAt: now,
              id: input.id,
              kind: input.kind,
              ...(input.model === undefined ? {} : { model: input.model }),
              ...(input.parentSessionId === undefined
                ? {}
                : { parentSessionId: input.parentSessionId }),
              ...(input.provider === undefined
                ? {}
                : { provider: input.provider }),
              ref: structuredClone(input.ref),
              stats: emptySessionStats(),
              status: "idle",
              stepPath: [...input.stepPath],
              updatedAt: now,
            }
          : {
              ...prior,
              ...(input.model === undefined ? {} : { model: input.model }),
              ...(input.provider === undefined
                ? {}
                : { provider: input.provider }),
              ref: structuredClone(input.ref),
              status: prior.status === "closed" ? "idle" : prior.status,
              updatedAt: now,
            };
      entries.set(input.id, next);
      persist();
      parent?.register(input);
      return cloneSession(next);
    },
    setStatus(sessionId, status) {
      const current = entries.get(sessionId);
      if (current !== undefined && current.status !== status) {
        entries.set(sessionId, {
          ...current,
          status,
          updatedAt: Date.now(),
        });
        persist();
      }
      parent?.setStatus(sessionId, status);
    },
    stats() {
      return aggregateStats([...entries.values()]);
    },
  };
}
