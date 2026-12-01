import { AsyncLocalStorage } from "node:async_hooks";
import type { Principal } from "@foundry/authorization";
import {
  ModuleGatewayError,
  type ModulePrincipal,
} from "@foundry/modules/gateway";
import type { WorksExecution } from "~/main/execution/contract";
import { denied } from "~/main/gateway/provider-kit";
import { WORKS_TASKS } from "~/shared/execution";

export const MODULE_BUS_LIMITS = Object.freeze({
  maxCallDepth: 4,
  maxTargets: 32,
});

interface ModuleBusOperationHandler {
  readonly description?: string;
  handle(
    input: unknown,
    context: {
      readonly caller: Principal;
      readonly signal: AbortSignal;
    }
  ): Promise<unknown>;
}

export interface ModuleBusPolicy {
  readonly targets: readonly string[];
}

interface ModuleBusOperationDescriptor {
  readonly description?: string;
  readonly moduleId: string;
  readonly operation: string;
  readonly target: string;
}

interface RegisteredOperation {
  readonly description?: string;
  readonly handler: ModuleBusOperationHandler;
  readonly moduleId: string;
  readonly operation: string;
}

function moduleBusTarget(moduleId: string, operation: string): string {
  return `${moduleId}:${operation}`;
}

export class ModuleBus {
  readonly #chain = new AsyncLocalStorage<readonly string[]>();
  readonly #execution: Pick<WorksExecution, "dispatch">;
  readonly #operations = new Map<string, RegisteredOperation>();

  constructor(options: {
    readonly execution: Pick<WorksExecution, "dispatch">;
  }) {
    this.#execution = options.execution;
  }

  registerOperation(
    moduleId: string,
    operation: string,
    handler: ModuleBusOperationHandler
  ): void {
    const target = moduleBusTarget(moduleId, operation);
    this.#operations.set(target, {
      ...(handler.description === undefined
        ? {}
        : { description: handler.description }),
      handler,
      moduleId,
      operation,
    });
  }

  unregisterModule(moduleId: string): number {
    let removed = 0;
    for (const [target, entry] of this.#operations) {
      if (entry.moduleId === moduleId) {
        this.#operations.delete(target);
        removed += 1;
      }
    }
    return removed;
  }

  listOperations(): readonly ModuleBusOperationDescriptor[] {
    return [...this.#operations.entries()]
      .map(([target, entry]) => ({
        ...(entry.description === undefined
          ? {}
          : { description: entry.description }),
        moduleId: entry.moduleId,
        operation: entry.operation,
        target,
      }))
      .sort((a, b) => a.target.localeCompare(b.target));
  }

  async call(
    principal: ModulePrincipal,
    input: {
      readonly input: unknown;
      readonly operation: string;
      readonly targetModuleId: string;
    },
    policy: ModuleBusPolicy,
    signal: AbortSignal
  ): Promise<{ readonly output: unknown; readonly target: string }> {
    const target = moduleBusTarget(input.targetModuleId, input.operation);
    if (!policy.targets.includes(target)) {
      throw denied(
        `Inter-module target "${target}" is not in this Module's approved allowlist`
      );
    }
    if (principal.moduleId === input.targetModuleId) {
      throw new ModuleGatewayError(
        "invalid-input",
        "A Module cannot invoke itself over works.modules.call"
      );
    }
    const existingChain = this.#chain.getStore() ?? [principal.moduleId];
    return await this.#invoke({
      caller: {
        id: principal.installationId,
        kind: "module.installation",
      },
      correlation: {
        installationId: principal.installationId,
        moduleId: principal.moduleId,
        operation: input.operation,
        runtimeInstanceId: principal.runtimeInstanceId,
        targetModuleId: input.targetModuleId,
      },
      existingChain,
      input: input.input,
      operation: input.operation,
      signal,
      targetModuleId: input.targetModuleId,
    });
  }

  async invokeExternal(input: {
    readonly caller: Principal;
    readonly input: unknown;
    readonly operation: string;
    readonly signal: AbortSignal;
    readonly targetModuleId: string;
  }): Promise<{ readonly output: unknown; readonly target: string }> {
    const existingChain = this.#chain.getStore() ?? [];
    return await this.#invoke({
      caller: input.caller,
      correlation: {
        callerId: input.caller.id,
        callerKind: input.caller.kind,
        moduleId: input.targetModuleId,
        operation: input.operation,
        targetModuleId: input.targetModuleId,
      },
      existingChain,
      input: input.input,
      operation: input.operation,
      signal: input.signal,
      targetModuleId: input.targetModuleId,
    });
  }

  async #invoke(request: {
    readonly caller: Principal;
    readonly correlation: Readonly<Record<string, string>>;
    readonly existingChain: readonly string[];
    readonly input: unknown;
    readonly operation: string;
    readonly signal: AbortSignal;
    readonly targetModuleId: string;
  }): Promise<{ readonly output: unknown; readonly target: string }> {
    if (request.existingChain.includes(request.targetModuleId)) {
      throw new ModuleGatewayError(
        "invalid-input",
        `Cyclic inter-module call detected: ${[...request.existingChain, request.targetModuleId].join(" -> ")}`
      );
    }
    if (request.existingChain.length >= MODULE_BUS_LIMITS.maxCallDepth) {
      throw new ModuleGatewayError(
        "capacity-exceeded",
        `Inter-module call depth limit (${MODULE_BUS_LIMITS.maxCallDepth}) exceeded`
      );
    }
    const target = moduleBusTarget(request.targetModuleId, request.operation);
    const entry = this.#operations.get(target);
    if (!entry) {
      throw new ModuleGatewayError(
        "provider-failure",
        `Target operation "${target}" is not available`
      );
    }
    const nextChain = [...request.existingChain, request.targetModuleId];
    const output = await this.#execution.dispatch(
      WORKS_TASKS.moduleCall,
      {
        correlation: request.correlation,
        signal: request.signal,
      },
      (context) =>
        this.#chain.run(nextChain, () =>
          entry.handler.handle(request.input, {
            caller: request.caller,
            signal: context.signal,
          })
        )
    );
    return { output, target };
  }
}
