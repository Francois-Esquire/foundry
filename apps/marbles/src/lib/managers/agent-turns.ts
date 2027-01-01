import type {
  HarnessSession,
  TurnOptions as HarnessTurnOptions,
  SessionHarness,
} from "@foundry/agents/harness";
import type {
  SessionEvent,
  SessionInput,
  SessionMessage,
  SessionStream,
  SessionUsage,
  TurnEnding,
} from "@foundry/agents/session";
import { tryAsync } from "@foundry/lib/errors";
import { isPrompt, type Prompt } from "@foundry/prompts";
import type { InferGenerateOutput, InferStreamOutput, Output } from "ai";
import { normalizeOutput } from "~/lib/definitions/output";
import type {
  AgentSettings,
  OutputSpec,
  ResolvedOutput,
  Session,
  SessionActivity,
  SessionRef,
  SessionReply,
  SessionStats,
  TurnInput,
  TurnOptions,
} from "~/lib/definitions/types";
import type { RecordObservation } from "~/lib/executions/observations";
import { observeTurn, toolObserver } from "~/lib/executions/observations";
import {
  addTurnStats,
  emptySessionStats,
  type TurnStatsDelta,
  turnDeltaOf,
} from "~/lib/runs/session-tracker";
import type { StepWork } from "~/lib/runs/step-work";
import { threadPart } from "~/lib/runs/thread";
import type { RecordedUsageFact } from "~/lib/usage";

export interface LiveSession {
  markClosed(): void;
  readonly ref: SessionRef;
  running?: Promise<unknown>;
  setWaiting(waiting: boolean): void;
  steer?: string;
  turn?: AbortController;
}

export interface SessionTurnSite {
  readonly agent?: string;
  compileInput?(prompt: Prompt): string;
  consumed?(
    message: SessionMessage,
    usage?: SessionUsage,
    ending?: TurnEnding
  ): Promise<RecordedUsageFact | undefined> | RecordedUsageFact | undefined;
  readonly initialStats?: SessionStats;
  readonly observe?: RecordObservation;
  onStatus?(status: SessionActivity): void;
  onTurnComplete?(delta: TurnStatsDelta): void;
  readonly recorded?: SessionRef;
  signal(): AbortSignal;
  takeResume(): string | undefined;
  track(live: LiveSession): void;
  readonly work?: StepWork;
  write(value: unknown): void;
}

function endOf(message: SessionReply<Output.Output>): SessionEvent {
  if (message.status === "complete") {
    return { message, type: "finish", usage: message.usage };
  }
  const failure = message.parts.findLast((part) => part.type === "error");
  return {
    error: new Error(
      failure?.type === "error" ? failure.message : "The turn failed."
    ),
    type: "error",
  };
}

function textOf(message: SessionMessage): string {
  return message.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
}

export function replyOf<OUTPUT extends Output.Output>(
  message: SessionMessage
): SessionReply<OUTPUT> {
  return {
    ...message,
    output: message.metadata?.output as InferGenerateOutput<OUTPUT>,
    text: textOf(message),
    usage: message.metadata?.usage ?? {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    },
  };
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof DOMException !== "undefined" &&
      error instanceof DOMException &&
      error.name === "AbortError")
  );
}

export function replayedStream<OUTPUT extends Output.Output>(
  reply: SessionReply<OUTPUT>
): SessionStream<OUTPUT> {
  return {
    async *[Symbol.asyncIterator]() {
      yield* [endOf(reply)];
    },
    ending: Promise.resolve({
      calls: [],
      status: reply.status === "error" ? "failed" : "complete",
    }),
    message: Promise.resolve(reply),
    outcome: Promise.resolve("complete"),
    output: Promise.resolve(reply.output),
    partialOutputStream: (async function* () {
      yield* [];
    })(),
    result: Promise.resolve(undefined),
    text: Promise.resolve(reply.text),
    usage: Promise.resolve(reply.usage),
  };
}

export function wrapAgentSession<DEFAULT extends Output.Output = never>(
  harness: SessionHarness | HarnessSession,
  ref: SessionRef,
  site: SessionTurnSite,
  settings: AgentSettings<DEFAULT> = {}
): Session<DEFAULT> {
  let closed = false;
  let waiting = false;
  let status: SessionActivity = "idle";
  let stats: SessionStats =
    site.initialStats === undefined
      ? emptySessionStats()
      : {
          ...(site.initialStats.costUsd === undefined
            ? {}
            : { costUsd: site.initialStats.costUsd }),
          durationMs: site.initialStats.durationMs,
          tokens: { ...site.initialStats.tokens },
          turns: site.initialStats.turns,
        };
  const setStatus = (next: SessionActivity) => {
    if (status === next) {
      return;
    }
    status = next;
    site.onStatus?.(next);
  };
  const live: LiveSession = {
    markClosed: () => {
      closed = true;
      waiting = false;
      setStatus("closed");
    },
    ref,
    setWaiting: (next) => {
      if (closed) {
        return;
      }
      waiting = next;
      if (next) {
        setStatus("waiting");
      } else {
        setStatus(live.turn === undefined ? "idle" : "running");
      }
    },
  };
  site.track(live);
  const check = () => site.signal().throwIfAborted();
  const compileTurn = (input: TurnInput): SessionInput =>
    isPrompt(input) ? (site.compileInput?.(input) ?? input.text) : input;
  const withResume = (compiled: SessionInput): SessionInput => {
    if (!(site.recorded && typeof compiled === "string")) {
      return compiled;
    }
    const prompt = site.takeResume();
    if (prompt === undefined) {
      return compiled;
    }
    site.write(`\n[resume] ${prompt}\n`);
    return `${prompt}\n\n${compiled}`;
  };
  const stream = <OUTPUT extends OutputSpec = DEFAULT>(
    input: TurnInput,
    turnOptions?: TurnOptions<OUTPUT>
  ): SessionStream<ResolvedOutput<OUTPUT>> => {
    const merged = { ...settings, ...turnOptions };
    const options = {
      ...merged,
      ...(merged.output === undefined
        ? {}
        : { output: normalizeOutput(merged.output) }),
    } as HarnessTurnOptions<ResolvedOutput<OUTPUT>>;
    check();
    if (live.turn !== undefined) {
      throw new Error("A session can run only one turn at a time.");
    }
    const compiled = compileTurn(input);
    const ended = site.work?.begin({
      ...(site.agent === undefined ? {} : { agent: site.agent }),
      kind: "agent",
      ...(ref.model === undefined ? {} : { model: ref.model }),
      ...(ref.provider === undefined ? {} : { provider: ref.provider }),
      sessionId: ref.id,
      steer: (prompt) => {
        live.steer = prompt;
        live.turn?.abort(new Error("steered"));
      },
    });
    let nextInput = withResume(compiled);
    let controller!: ReadableStreamDefaultController<SessionEvent>;
    const events = new ReadableStream<SessionEvent>({
      start(value) {
        controller = value;
      },
    });
    let partialController!: ReadableStreamDefaultController<
      InferStreamOutput<ResolvedOutput<OUTPUT>>
    >;
    const partials = new ReadableStream<
      InferStreamOutput<ResolvedOutput<OUTPUT>>
    >({
      start(value) {
        partialController = value;
      },
    });
    const openTurn = (next: SessionInput) => {
      const turn = new AbortController();
      live.turn = turn;
      const signal = AbortSignal.any([
        site.signal(),
        turn.signal,
        ...(options?.signal ? [options.signal] : []),
      ]);
      const streamOptions: HarnessTurnOptions<ResolvedOutput<OUTPUT>> = {
        ...options,
        onText: (delta) => {
          site.write(delta);
          options?.onText?.(delta);
        },
        signal,
      };
      if (!site.observe) {
        return harness.stream(next, streamOptions);
      }
      const provider = ref.provider ?? harness.route.provider;
      return observeTurn(
        site.observe,
        {
          model: ref.model ?? harness.route.id,
          ...(provider === undefined ? {} : { provider }),
          sessionId: ref.id,
          signal,
        },
        () => harness.stream(next, streamOptions)
      );
    };
    const tools = site.observe ? toolObserver(site.observe, ref.id) : undefined;
    const publishEvents = async (
      current: SessionStream<ResolvedOutput<OUTPUT>>
    ) => {
      const publishPartials = (async () => {
        for await (const partial of current.partialOutputStream) {
          partialController.enqueue(partial);
        }
      })();
      publishPartials.catch(() => undefined);
      for await (const event of current) {
        tools?.event(event);
        const part =
          event.type === "tool-call" ||
          (event.type === "tool-result" && !event.preliminary)
            ? threadPart(event)
            : undefined;
        if (part) {
          site.write({ ...part, session: ref.id });
        }
        if (
          event.type !== "finish" &&
          !(event.type === "error" && live.steer !== undefined)
        ) {
          controller.enqueue(event);
        }
      }
      await publishPartials;
    };
    const recordUsage = async (
      turnMessage: SessionMessage,
      turnUsage?: SessionUsage,
      turnEnding?: TurnEnding
    ) => {
      const fact = await site.consumed?.(turnMessage, turnUsage, turnEnding);
      const delta = turnDeltaOf(turnMessage, turnUsage, fact);
      stats = addTurnStats(stats, delta);
      site.onTurnComplete?.(delta);
    };
    const finishTurn = async (
      current: SessionStream<ResolvedOutput<OUTPUT>>,
      turnMessage: SessionMessage,
      turnEnding: TurnEnding
    ) => {
      ended?.();
      const turnOutcome = await current.outcome;
      const turnUsage = await current.usage;
      await recordUsage(turnMessage, turnUsage, turnEnding);
      if (turnMessage.status === "complete") {
        controller.enqueue({
          message: turnMessage,
          type: "finish",
          usage: turnUsage,
        });
      }
      controller.close();
      partialController.close();
      return {
        current,
        ending: turnEnding,
        message: turnMessage,
        outcome: turnOutcome,
        usage: turnUsage,
      };
    };
    let currentStream: SessionStream<ResolvedOutput<OUTPUT>> | undefined;
    let lastEnding: TurnEnding | undefined;
    const run = async () => {
      setStatus("running");
      try {
        for (;;) {
          currentStream = undefined;
          lastEnding = undefined;
          check();
          const current = openTurn(nextInput);
          currentStream = current;
          await publishEvents(current);
          const turnEnding = await current.ending;
          lastEnding = turnEnding;
          const turnMessage = await current.message;
          if (live.steer !== undefined || site.signal().aborted) {
            const turnUsage = await current.usage.catch(() => undefined);
            await recordUsage(turnMessage, turnUsage, turnEnding);
          }
          check();
          if (live.steer !== undefined) {
            nextInput = live.steer;
            live.steer = undefined;
            site.write(`\n[steer] ${nextInput}\n`);
            continue;
          }
          return await finishTurn(current, turnMessage, turnEnding);
        }
      } catch (error) {
        controller.error(error);
        partialController.error(error);
        throw error;
      } finally {
        ended?.();
        tools?.end();
        live.turn = undefined;
        live.steer = undefined;
        waiting = false;
        if (!closed) {
          setStatus("idle");
        }
      }
    };
    const turns = run();
    live.running = turns;
    turns
      .finally(() => {
        if (live.running === turns) {
          live.running = undefined;
        }
      })
      .catch(() => undefined);
    const ending: Promise<TurnEnding> = turns.then(
      (value) => value.ending,
      async (error) => {
        if (lastEnding !== undefined) {
          return lastEnding;
        }
        const activeStream = currentStream;
        const streamEnding =
          activeStream && (await tryAsync(() => activeStream.ending));
        if (streamEnding !== undefined) {
          return streamEnding;
        }
        const err = error instanceof Error ? error : new Error(String(error));
        const cancelled =
          site.signal().aborted ||
          options?.signal?.aborted === true ||
          isAbortError(err);
        return {
          calls: [],
          error: err,
          status: cancelled ? "cancelled" : "failed",
        };
      }
    );
    const message = turns.then((value) => value.message);
    const outcome = turns.then((value) => value.outcome);
    const output = turns.then((value) => value.current.output);
    const result = turns.then((value) => value.current.result);
    const text = message.then(textOf);
    const usage = turns.then((value) => value.usage);
    for (const final of [
      ending,
      message,
      outcome,
      output,
      result,
      text,
      usage,
    ]) {
      final.catch(() => undefined);
    }
    return {
      [Symbol.asyncIterator]: () => events.values({ preventCancel: true }),
      ending,
      message,
      outcome,
      output,
      partialOutputStream: partials.values({ preventCancel: true }),
      result,
      text,
      usage,
    };
  };
  return {
    agentId: site.agent ?? "",
    async generate(input, options) {
      const turn = stream(input, options);
      const message = await turn.message;
      const [output, usage, result] = await Promise.all([
        turn.output,
        turn.usage,
        turn.result,
      ]);
      return {
        ...message,
        output,
        ...(result ? { result } : {}),
        text: textOf(message),
        usage,
      };
    },
    harness,
    ref,
    get stats() {
      return {
        ...(stats.costUsd === undefined ? {} : { costUsd: stats.costUsd }),
        durationMs: stats.durationMs,
        tokens: { ...stats.tokens },
        turns: stats.turns,
      };
    },
    get status() {
      if (closed) {
        return "closed";
      }
      if (waiting) {
        return "waiting";
      }
      return status;
    },
    stream,
  };
}
