import { randomUUID } from "node:crypto";
import {
  ModuleGatewayError,
  type ModulePrincipal,
} from "@foundry/modules/gateway";
import type { TaskContext } from "@foundry.sh/marbles/lib";
import type { WorksExecution } from "~/main/execution/contract";
import { WORKS_TASKS } from "~/shared/execution";
import {
  type AiCapabilityPolicy,
  type AiModelRouter,
  type AiTokenUsage,
  estimateInputTokens,
  ModuleTokenBudget,
  normalizeUsage,
  resolveAllowedRoute,
  type TokenBudgetReservation,
} from "./budget";

interface AiGenerateInput {
  readonly maxOutputTokens?: number;
  readonly model?: string;
  readonly prompt: string;
  readonly system?: string;
}

interface AiGenerateResult {
  readonly finishReason: string;
  readonly model: string;
  readonly provider: string;
  readonly text: string;
  readonly usage: AiTokenUsage;
}

type AiStreamEvent =
  | { readonly text: string; readonly type: "delta" }
  | {
      readonly finishReason: string;
      readonly model: string;
      readonly provider: string;
      readonly text: string;
      readonly type: "finish";
      readonly usage: AiTokenUsage;
    };

interface ModuleAiOptions {
  readonly budget?: ModuleTokenBudget;
  readonly execution: Pick<WorksExecution, "dispatch" | "launch">;
  readonly models: AiModelRouter;
}

interface ActiveAiCall {
  readonly controller: AbortController;
  readonly installationId: string;
  readonly settled: Promise<void>;
}

function linkSignal(source: AbortSignal, target: AbortController): () => void {
  const forward = () => {
    if (!target.signal.aborted) {
      target.abort(source.reason ?? new Error("AI request was cancelled"));
    }
  };
  if (source.aborted) {
    forward();
    return () => undefined;
  }
  source.addEventListener("abort", forward, { once: true });
  return () => {
    source.removeEventListener("abort", forward);
  };
}

function streamFailureError(
  failure: unknown,
  aborted: boolean
): ModuleGatewayError {
  if (failure instanceof ModuleGatewayError) {
    return failure;
  }
  if (aborted) {
    return new ModuleGatewayError("cancelled", "AI stream was cancelled", {
      cause: failure,
    });
  }
  return new ModuleGatewayError("provider-failure", "AI stream failed", {
    cause: failure,
  });
}

export class ModuleAi {
  readonly #active = new Set<ActiveAiCall>();
  readonly #budget: ModuleTokenBudget;
  readonly #execution: ModuleAiOptions["execution"];
  readonly #models: AiModelRouter;

  constructor(options: ModuleAiOptions) {
    this.#budget = options.budget ?? new ModuleTokenBudget();
    this.#execution = options.execution;
    this.#models = options.models;
  }

  async generate(
    principal: ModulePrincipal,
    input: AiGenerateInput,
    policy: AiCapabilityPolicy,
    signal: AbortSignal
  ): Promise<AiGenerateResult> {
    const { result } = await this.#launchTurn({
      input,
      policy,
      principal,
      signal,
      taskName: WORKS_TASKS.aiGenerate,
    });
    return await result;
  }

  async *stream(
    principal: ModulePrincipal,
    input: AiGenerateInput,
    policy: AiCapabilityPolicy,
    signal: AbortSignal
  ): AsyncGenerator<AiStreamEvent, void> {
    const queue: AiStreamEvent[] = [];
    let wake: (() => void) | undefined;
    let done = false;
    let failure: unknown;

    const push = (event: AiStreamEvent) => {
      queue.push(event);
      wake?.();
    };

    const { controller, result } = await this.#launchTurn({
      input,
      onDelta: (text) => push({ text, type: "delta" }),
      policy,
      principal,
      signal,
      taskName: WORKS_TASKS.aiStream,
    });

    result.then(
      (finalResult) => {
        push({ ...finalResult, type: "finish" });
        done = true;
        wake?.();
      },
      (error: unknown) => {
        failure = error;
        done = true;
        wake?.();
      }
    );

    try {
      for (;;) {
        while (queue.length > 0) {
          const event = queue.shift();
          if (event !== undefined) {
            yield event;
          }
        }
        if (done) {
          if (failure !== undefined) {
            throw streamFailureError(failure, controller.signal.aborted);
          }
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    } finally {
      if (!(done || controller.signal.aborted)) {
        controller.abort(new Error("AI stream consumer closed"));
      }
    }
  }

  async stoppedInstallation(installationId: string): Promise<void> {
    await this.#cancelActive((call) => call.installationId === installationId);
    this.#budget.clearInstallation(installationId);
  }

  async shutdown(): Promise<void> {
    await this.#cancelActive(() => true);
  }

  async #cancelActive(matches: (call: ActiveAiCall) => boolean): Promise<void> {
    const matching = [...this.#active].filter(matches);
    for (const call of matching) {
      if (!call.controller.signal.aborted) {
        call.controller.abort(
          new ModuleGatewayError("cancelled", "Module stopped")
        );
      }
    }
    await Promise.allSettled(matching.map((call) => call.settled));
  }

  async #launchTurn(options: {
    readonly input: AiGenerateInput;
    readonly onDelta?: (delta: string) => void;
    readonly policy: AiCapabilityPolicy;
    readonly principal: ModulePrincipal;
    readonly signal: AbortSignal;
    readonly taskName: string;
  }): Promise<{
    readonly controller: AbortController;
    readonly result: Promise<AiGenerateResult>;
  }> {
    const { input, onDelta, policy, principal, signal, taskName } = options;
    const route = resolveAllowedRoute(this.#models, policy, input.model);
    if (signal.aborted) {
      throw new ModuleGatewayError("cancelled", "AI request was cancelled", {
        cause: signal.reason,
      });
    }

    const reservation = this.#budget.reserve({
      estimatedInputTokens: estimateInputTokens(input.prompt, input.system),
      installationId: principal.installationId,
      policy,
      ...(input.maxOutputTokens === undefined
        ? {}
        : { requestedMaxOutputTokens: input.maxOutputTokens }),
      runtimeInstanceId: principal.runtimeInstanceId,
    });

    const controller = new AbortController();
    const unlink = linkSignal(signal, controller);
    const settled = Promise.withResolvers<void>();
    const active: ActiveAiCall = {
      controller,
      installationId: principal.installationId,
      settled: settled.promise,
    };
    this.#active.add(active);

    const finalize = () => {
      unlink();
      reservation.settle();
      this.#active.delete(active);
      settled.resolve();
    };

    let launched: {
      readonly id: string;
      readonly result: Promise<AiGenerateResult>;
    };
    try {
      launched = await this.#execution.launch<AiGenerateResult>(
        taskName,
        {
          correlation: {
            installationId: principal.installationId,
            model: route.model,
            moduleId: principal.moduleId,
            provider: route.provider,
            runtimeInstanceId: principal.runtimeInstanceId,
          },
          queue: { kind: "workflows", moduleId: principal.moduleId },
          signal: controller.signal,
        },
        (context) =>
          this.#executeTurn({
            context,
            input,
            ...(onDelta === undefined ? {} : { onDelta }),
            reservation,
            route,
          })
      );
    } catch (error) {
      finalize();
      throw error;
    }

    const result = launched.result.finally(finalize);
    return { controller, result };
  }

  async #executeTurn(options: {
    readonly context: TaskContext;
    readonly input: AiGenerateInput;
    readonly onDelta?: (delta: string) => void;
    readonly reservation: TokenBudgetReservation;
    readonly route: { readonly model: string; readonly provider: string };
  }): Promise<AiGenerateResult> {
    const { context, input, onDelta, reservation, route } = options;
    const session = await context.agents.session({
      id: `works-ai-${randomUUID()}`,
      kind: "agent",
      model: route.model,
      prompt: input.system ?? "",
      provider: route.provider,
    });
    const turn = session.stream(input.prompt, {
      maxOutputTokens: reservation.maxOutputTokens,
      signal: context.signal,
    });
    let assembled = "";
    let streamError: unknown;
    let recordedUsage: AiTokenUsage | undefined;
    try {
      for await (const event of turn) {
        if (event.type === "text-delta") {
          assembled += event.delta;
          onDelta?.(event.delta);
        } else if (event.type === "error") {
          streamError = event.error;
          break;
        }
      }
      if (streamError !== undefined) {
        throw streamError;
      }
      const [message, finalText, rawUsage] = await Promise.all([
        turn.message,
        turn.text,
        turn.usage,
      ]);
      recordedUsage = normalizeUsage(rawUsage);
      reservation.settle(recordedUsage);
      return {
        finishReason: message.status,
        model: route.model,
        provider: route.provider,
        text: finalText || assembled,
        usage: recordedUsage,
      };
    } finally {
      if (recordedUsage === undefined) {
        const failedUsage = await turn.usage.catch(() => undefined);
        reservation.settle(
          failedUsage === undefined ? undefined : normalizeUsage(failedUsage)
        );
      }
    }
  }
}
