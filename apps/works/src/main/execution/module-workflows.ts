import { createHash } from "node:crypto";
import type { Permit } from "@foundry/authorization";
import {
  ModuleGatewayError,
  type ModulePrincipal,
} from "@foundry/modules/gateway";
import type { ExecutionRun } from "@foundry.sh/marbles/engine";
import {
  type ExecutionStatus,
  SETTLED_EXECUTION_STATUSES,
} from "@foundry.sh/marbles/statuses";
import { latest } from "~/main/platform/latest";
import { KeyedTurns } from "~/main/platform/turns";
import type { WorksExecution } from "./contract";
import {
  WORKS_WORKFLOWS,
  type WorkflowModels,
  type WorkflowRegistry,
  workflowIdentity,
} from "./workflows";

interface StartReceipt {
  readonly execution: string;
  readonly input: string;
  readonly runtimeInstanceId: string;
  status: ExecutionStatus;
}

export interface WorkflowStart {
  readonly input: unknown;
  readonly request: string;
  readonly version: number;
  readonly workflow: string;
}

export interface WorkflowStarted {
  readonly execution: string;
  readonly retried: boolean;
  readonly status: ExecutionStatus;
}

export interface WorkflowExecutionState {
  readonly error: { readonly code: string; readonly message?: string } | null;
  readonly execution: string;
  readonly output: unknown;
  readonly progress: unknown;
  readonly revision: number;
  readonly status: ExecutionStatus;
  readonly workflow: string;
}

export interface WorkflowExecutionEvent extends WorkflowExecutionState {
  readonly kind: "snapshot" | "update";
}

export interface ModuleWorkflowsOptions {
  readonly execution: Pick<WorksExecution, "cancel" | "launch" | "runs">;
  readonly models: WorkflowModels;
  readonly registry?: WorkflowRegistry;
}

const unavailable = () =>
  new ModuleGatewayError("unauthorized", "This execution is not available");

function isSettled(run: Pick<ExecutionRun, "status">): boolean {
  return SETTLED_EXECUTION_STATUSES.has(run.status);
}

export class ModuleWorkflows {
  readonly #execution: ModuleWorkflowsOptions["execution"];
  readonly #models: WorkflowModels;
  readonly #outputs = new Map<string, unknown>();
  readonly #receipts = new Map<string, Map<string, StartReceipt>>();
  readonly #registry: WorkflowRegistry;
  readonly #turns = new KeyedTurns<string>();

  constructor(options: ModuleWorkflowsOptions) {
    this.#execution = options.execution;
    this.#models = options.models;
    this.#registry = options.registry ?? WORKS_WORKFLOWS;
  }

  start(
    principal: ModulePrincipal,
    start: WorkflowStart,
    authorize?: () => Promise<Permit | undefined>
  ): Promise<WorkflowStarted> {
    const identity = workflowIdentity(start.workflow, start.version);
    const workflow = this.#registry.get(identity);
    if (!workflow) {
      throw new ModuleGatewayError(
        "invalid-input",
        `${identity} is not a registered workflow`
      );
    }
    const parsed = workflow.input.safeParse(start.input);
    if (!parsed.success) {
      throw new ModuleGatewayError(
        "invalid-input",
        `The input for ${identity} is invalid`
      );
    }
    const input = parsed.data;
    const digest = createHash("sha256")
      .update(JSON.stringify({ input, workflow: identity }))
      .digest("hex");
    const { installationId, moduleId, runtimeInstanceId } = principal;
    return this.#turns.run(installationId, async () => {
      const earlier = this.#execution.runs
        .list()
        .find(
          (run) =>
            run.correlation.workflow !== undefined &&
            run.correlation.installationId === installationId &&
            run.correlation.request === start.request
        );
      const receipts =
        this.#receipts.get(installationId) ?? new Map<string, StartReceipt>();
      this.#receipts.set(installationId, receipts);
      const receipt =
        receipts.get(start.request) ??
        (earlier
          ? {
              execution: earlier.id,
              input: earlier.correlation.input ?? "",
              runtimeInstanceId: earlier.correlation.runtimeInstanceId ?? "",
              status: earlier.status,
            }
          : undefined);
      if (receipt) {
        receipts.set(start.request, receipt);
        if (receipt.runtimeInstanceId !== runtimeInstanceId) {
          throw new ModuleGatewayError(
            "unauthorized",
            "This request was started by an earlier run of this app"
          );
        }
        if (receipt.input !== digest) {
          throw new ModuleGatewayError(
            "invalid-input",
            "This request was already used to start other work"
          );
        }
        return {
          execution: receipt.execution,
          retried: true,
          status:
            this.#execution.runs.get(receipt.execution)?.status ??
            receipt.status,
        };
      }
      const permit = await authorize?.();
      let launched: Awaited<ReturnType<WorksExecution["launch"]>>;
      try {
        launched = await this.#execution.launch(
          identity,
          {
            correlation: {
              input: digest,
              installationId,
              moduleId,
              request: start.request,
              runtimeInstanceId,
              workflow: identity,
            },
            queue: { kind: "workflows", moduleId },
            ...(permit === undefined ? {} : { signal: permit.signal }),
          },
          async (context) => {
            const output = await workflow.run(input, {
              models: this.#models,
              progress: (value) => context.progress(value),
              signal: context.signal,
              task: context,
            });
            this.#remember(context.run.id, output);
            return output;
          }
        );
      } catch (error) {
        permit?.release();
        throw error;
      }
      const { id, result } = launched;
      const retained: StartReceipt = {
        execution: id,
        input: digest,
        runtimeInstanceId,
        status: "queued",
      };
      receipts.set(start.request, retained);
      result
        .then(
          () => {
            retained.status = "complete";
          },
          () => {
            retained.status = this.#execution.runs.get(id)?.status ?? "failed";
          }
        )
        .finally(() => {
          permit?.release();
        });
      return {
        execution: id,
        retried: false,
        status: this.#execution.runs.get(id)?.status ?? "queued",
      };
    });
  }

  async *watch(
    principal: ModulePrincipal,
    id: string,
    signal: AbortSignal
  ): AsyncGenerator<WorkflowExecutionEvent, void> {
    this.#owned(principal, id);
    const { runs } = this.#execution;
    let kind: WorkflowExecutionEvent["kind"] = "snapshot";
    for await (const run of latest({
      read: () => runs.get(id),
      same: (sent, next) => next.revision <= sent.revision,
      signal,
      async subscribe(changed) {
        const subscription = await runs.subscribe((changedRun) => {
          if (changedRun.id === id) {
            changed();
          }
        });
        return () => subscription.unsubscribe();
      },
    })) {
      yield { kind, ...this.#state(run) };
      kind = "update";
      if (isSettled(run)) {
        return;
      }
    }
  }

  async cancel(
    principal: ModulePrincipal,
    id: string
  ): Promise<{ status: ExecutionStatus }> {
    const run = this.#owned(principal, id);
    if (!isSettled(run)) {
      await this.#execution.cancel(id);
    }
    return { status: this.#execution.runs.get(id)?.status ?? run.status };
  }

  cancelInstallation(installationId: string): Promise<void> {
    return this.#turns.run(installationId, () =>
      this.#cancelOpen(
        (run) => run.correlation.installationId === installationId
      )
    );
  }

  async stoppedInstallation(installationId: string): Promise<void> {
    await this.cancelInstallation(installationId);
    this.#receipts.delete(installationId);
  }

  shutdown(): Promise<void> {
    return this.#cancelOpen(() => true);
  }

  async #cancelOpen(matches: (run: ExecutionRun) => boolean) {
    const open = this.#execution.runs
      .list()
      .filter(
        (run) =>
          run.correlation.workflow !== undefined &&
          !isSettled(run) &&
          matches(run)
      );
    await Promise.all(
      open.map((run) => this.#execution.cancel(run.id).catch(() => undefined))
    );
  }

  #owned(principal: ModulePrincipal, id: string): ExecutionRun {
    const run = this.#execution.runs.get(id);
    if (
      !run ||
      run.correlation.workflow === undefined ||
      run.correlation.installationId !== principal.installationId ||
      run.correlation.runtimeInstanceId !== principal.runtimeInstanceId
    ) {
      throw unavailable();
    }
    return run;
  }

  #remember(id: string, output: unknown) {
    this.#outputs.set(id, output);
    for (const key of this.#outputs.keys()) {
      if (!this.#execution.runs.get(key)) {
        this.#outputs.delete(key);
      }
    }
  }

  #state(run: ExecutionRun): WorkflowExecutionState {
    return {
      error:
        run.status === "complete" || run.error === undefined
          ? null
          : {
              code: run.error.code,
              ...(run.status === "failed" && run.error.message !== undefined
                ? { message: run.error.message }
                : {}),
            },
      execution: run.id,
      output:
        run.status === "complete" ? (this.#outputs.get(run.id) ?? null) : null,
      progress: run.progress ?? null,
      revision: run.revision,
      status: run.status,
      workflow: run.name,
    };
  }
}
