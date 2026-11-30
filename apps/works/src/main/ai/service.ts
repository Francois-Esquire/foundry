import { randomUUID } from "node:crypto";
import {
  ModuleGatewayError,
  type ModulePrincipal,
} from "@foundry/modules/gateway";
import type { WorksExecution } from "~/main/execution/contract";
import { WORKS_TASKS } from "~/shared/execution";
import {
  type AiCapabilityPolicy,
  type AiModelRouter,
  type AiTokenUsage,
  ModuleTokenBudget,
  normalizeUsage,
  resolveAllowedRoute,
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

export class ModuleAi {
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
    const route = resolveAllowedRoute(this.#models, policy, input.model);
    const remaining = this.#budget.assertAvailable(
      principal.installationId,
      principal.runtimeInstanceId,
      policy.maxTokensPerSession
    );
    const maxOutputTokens = Math.min(
      input.maxOutputTokens ?? policy.maxTokensPerRequest,
      policy.maxTokensPerRequest,
      remaining
    );

    return await this.#execution.dispatch(
      WORKS_TASKS.aiGenerate,
      {
        correlation: {
          installationId: principal.installationId,
          model: route.model,
          moduleId: principal.moduleId,
          provider: route.provider,
          runtimeInstanceId: principal.runtimeInstanceId,
        },
        queue: { kind: "workflows", moduleId: principal.moduleId },
        signal,
      },
      async (context) => {
        const session = await context.agents.session({
          id: `works-ai-${randomUUID()}`,
          kind: "agent",
          model: route.model,
          prompt: input.system ?? "",
          provider: route.provider,
        });
        const reply = await session.generate(input.prompt, {
          maxOutputTokens,
          signal: context.signal,
        });
        const usage = normalizeUsage(reply.usage);
        this.#budget.record(
          principal.installationId,
          principal.runtimeInstanceId,
          usage
        );
        return {
          finishReason: reply.status,
          model: route.model,
          provider: route.provider,
          text: reply.text,
          usage,
        };
      }
    );
  }

  async *stream(
    principal: ModulePrincipal,
    input: AiGenerateInput,
    policy: AiCapabilityPolicy,
    signal: AbortSignal
  ): AsyncGenerator<AiStreamEvent, void> {
    const route = resolveAllowedRoute(this.#models, policy, input.model);
    const remaining = this.#budget.assertAvailable(
      principal.installationId,
      principal.runtimeInstanceId,
      policy.maxTokensPerSession
    );
    const maxOutputTokens = Math.min(
      input.maxOutputTokens ?? policy.maxTokensPerRequest,
      policy.maxTokensPerRequest,
      remaining
    );

    const queue: AiStreamEvent[] = [];
    let wake: (() => void) | undefined;
    let done = false;
    let failure: unknown;

    const push = (event: AiStreamEvent) => {
      queue.push(event);
      wake?.();
    };

    const launched = await this.#execution.launch(
      WORKS_TASKS.aiStream,
      {
        correlation: {
          installationId: principal.installationId,
          model: route.model,
          moduleId: principal.moduleId,
          provider: route.provider,
          runtimeInstanceId: principal.runtimeInstanceId,
        },
        queue: { kind: "workflows", moduleId: principal.moduleId },
        signal,
      },
      async (context) => {
        const session = await context.agents.session({
          id: `works-ai-${randomUUID()}`,
          kind: "agent",
          model: route.model,
          prompt: input.system ?? "",
          provider: route.provider,
        });
        const turn = session.stream(input.prompt, {
          maxOutputTokens,
          signal: context.signal,
        });
        let assembled = "";
        for await (const event of turn) {
          if (event.type === "text-delta") {
            assembled += event.delta;
            push({ text: event.delta, type: "delta" });
          } else if (event.type === "error") {
            throw event.error;
          }
        }
        const [message, finalText, rawUsage] = await Promise.all([
          turn.message,
          turn.text,
          turn.usage,
        ]);
        const usage = normalizeUsage(rawUsage);
        this.#budget.record(
          principal.installationId,
          principal.runtimeInstanceId,
          usage
        );
        push({
          finishReason: message.status,
          model: route.model,
          provider: route.provider,
          text: finalText || assembled,
          type: "finish",
          usage,
        });
      }
    );

    launched.result.then(
      () => {
        done = true;
        wake?.();
      },
      (error: unknown) => {
        failure = error;
        done = true;
        wake?.();
      }
    );

    for (;;) {
      while (queue.length > 0) {
        const event = queue.shift();
        if (event !== undefined) {
          yield event;
        }
      }
      if (done) {
        if (failure !== undefined) {
          if (failure instanceof ModuleGatewayError) {
            throw failure;
          }
          if (signal.aborted) {
            throw new ModuleGatewayError(
              "cancelled",
              "AI stream was cancelled",
              { cause: failure }
            );
          }
          throw new ModuleGatewayError("provider-failure", "AI stream failed", {
            cause: failure,
          });
        }
        return;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = undefined;
    }
  }

  stoppedInstallation(installationId: string): void {
    this.#budget.clearInstallation(installationId);
  }
}
