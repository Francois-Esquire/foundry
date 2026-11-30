import { createHash, randomUUID } from "node:crypto";
import type {
  Authorization,
  Grant,
  GrantId,
  Permit,
  Principal,
} from "@foundry/authorization";
import {
  capabilityIdentity,
  MODULE_CAPABILITY_ACTION,
  moduleInstallationPrincipal,
} from "@foundry/modules";
import {
  ModuleGatewayError,
  type ModulePrincipal,
} from "@foundry/modules/gateway";
import {
  type ExecutionRun,
  type ExecutionStatus,
  SETTLED_EXECUTION_STATUSES,
} from "@foundry.sh/marbles/lib";
import type { WorksExecution } from "~/main/execution/contract";
import { denied } from "~/main/gateway/provider-kit";
import { KeyedTurns } from "~/main/platform/turns";
import { WORKS_TASKS } from "~/shared/execution";
import {
  type AgentCapabilityPolicy,
  type AiModelRouter,
  type AiTokenUsage,
  ModuleTokenBudget,
  normalizeUsage,
  resolveAllowedRoute,
} from "./budget";

const MODULE_DELEGATE_PRINCIPAL_KIND = "module.delegate";

interface AgentRunInput {
  readonly delegateCapabilities?: readonly string[];
  readonly maxSteps?: number;
  readonly model?: string;
  readonly prompt: string;
  readonly request: string;
  readonly system?: string;
}

interface AgentRunStarted {
  readonly execution: string;
  readonly retried: boolean;
  readonly status: ExecutionStatus;
}

interface AgentRunState {
  readonly error: { readonly code: string; readonly message?: string } | null;
  readonly execution: string;
  readonly model: string;
  readonly provider: string;
  readonly status: ExecutionStatus;
  readonly steps: number;
  readonly text: string;
  readonly usage: AiTokenUsage;
}

type AgentStreamEvent =
  | ({ readonly kind: "snapshot" } & AgentRunState)
  | {
      readonly delta: string;
      readonly execution: string;
      readonly kind: "delta";
    }
  | {
      readonly execution: string;
      readonly kind: "step";
      readonly step: number;
      readonly toolName?: string;
    }
  | ({ readonly kind: "status" } & AgentRunState);

interface ModuleAgentsOptions {
  readonly authorization?: Pick<
    Authorization,
    "authorize" | "grant" | "listGrants" | "revoke"
  >;
  readonly budget?: ModuleTokenBudget;
  readonly execution: Pick<WorksExecution, "cancel" | "launch" | "runs">;
  readonly models: AiModelRouter;
}

interface StartReceipt {
  readonly execution: string;
  readonly input: string;
  readonly runtimeInstanceId: string;
  status: ExecutionStatus;
}

interface LiveRunRecord {
  readonly delegatedGrantIds: GrantId[];
  readonly listeners: Set<(event: AgentStreamEvent) => void>;
  readonly permits: Permit[];
  state: AgentRunState;
}

const unavailable = () =>
  new ModuleGatewayError(
    "unauthorized",
    "This agent execution is not available"
  );

function isSettled(status: ExecutionStatus): boolean {
  return SETTLED_EXECUTION_STATUSES.has(status);
}

function normalizeCapabilityTarget(capability: string): string {
  return capability.includes("@")
    ? capability
    : capabilityIdentity(capability, 1);
}

function targetCoveredByGrant(grant: Grant, targetValue: string): boolean {
  const { target } = grant.scope;
  if (target.kind === "any") {
    return true;
  }
  if (target.kind === "exact") {
    return target.value === targetValue;
  }
  if (target.kind === "prefix") {
    return targetValue.startsWith(target.value);
  }
  if (target.kind === "in") {
    return target.values.includes(targetValue);
  }
  return false;
}

function linkPermitToController(
  permit: Permit,
  controller: AbortController
): () => void {
  const forward = () => {
    if (!controller.signal.aborted) {
      controller.abort(
        permit.signal.reason ?? new Error("Agent capability permit revoked")
      );
    }
  };
  if (permit.signal.aborted) {
    forward();
    return () => undefined;
  }
  permit.signal.addEventListener("abort", forward, { once: true });
  return () => {
    permit.signal.removeEventListener("abort", forward);
  };
}

export class ModuleAgents {
  readonly #authorization: ModuleAgentsOptions["authorization"];
  readonly #budget: ModuleTokenBudget;
  readonly #execution: ModuleAgentsOptions["execution"];
  readonly #live = new Map<string, LiveRunRecord>();
  readonly #models: AiModelRouter;
  readonly #receipts = new Map<string, Map<string, StartReceipt>>();
  readonly #turns = new KeyedTurns<string>();

  constructor(options: ModuleAgentsOptions) {
    this.#authorization = options.authorization;
    this.#budget = options.budget ?? new ModuleTokenBudget();
    this.#execution = options.execution;
    this.#models = options.models;
  }

  async run(
    principal: ModulePrincipal,
    input: AgentRunInput,
    policy: AgentCapabilityPolicy,
    authorize?: () => Promise<Permit | undefined>
  ): Promise<AgentRunStarted> {
    const route = resolveAllowedRoute(this.#models, policy, input.model);
    const delegateCapabilities = input.delegateCapabilities
      ? [...new Set(input.delegateCapabilities)].sort()
      : [];
    for (const capability of delegateCapabilities) {
      if (!policy.allowedCapabilities.includes(capability)) {
        throw denied(
          `Capability "${capability}" is not in this Module's approved agent delegation allowlist`
        );
      }
    }
    const maxSteps = Math.min(
      input.maxSteps ?? policy.maxSteps,
      policy.maxSteps
    );
    const digest = createHash("sha256")
      .update(
        JSON.stringify({
          delegateCapabilities,
          maxSteps,
          model: route.model,
          prompt: input.prompt,
          provider: route.provider,
          system: input.system ?? null,
        })
      )
      .digest("hex");
    const { installationId, moduleId, runtimeInstanceId } = principal;

    return await this.#turns.run(installationId, async () => {
      const existing = this.#existingReceipt(
        installationId,
        input.request,
        digest,
        runtimeInstanceId
      );
      if (existing !== undefined) {
        return existing;
      }

      const remainingTokens = this.#budget.assertAvailable(
        installationId,
        runtimeInstanceId,
        policy.maxTokensPerSession
      );
      const maxOutputTokens = Math.min(
        policy.maxTokensPerRequest,
        remainingTokens
      );

      const delegationId = randomUUID();
      const authority = await this.#acquireAuthority({
        authorize,
        delegateCapabilities,
        delegationId,
        principal,
      });

      let liveRecord: LiveRunRecord | undefined;
      let launched: Awaited<ReturnType<WorksExecution["launch"]>>;
      try {
        launched = await this.#execution.launch(
          WORKS_TASKS.agentRun,
          {
            correlation: {
              agentRun: "1",
              delegationId,
              input: digest,
              installationId,
              model: route.model,
              moduleId,
              provider: route.provider,
              request: input.request,
              runtimeInstanceId,
            },
            queue: { kind: "workflows", moduleId },
            signal: authority.controller.signal,
          },
          (context) => {
            const record = this.#ensureLive(context.run.id, {
              delegatedGrantIds: authority.delegatedGrantIds,
              model: route.model,
              permits: authority.permits,
              provider: route.provider,
            });
            liveRecord = record;
            return this.#executeAgentTurn({
              context,
              input,
              maxOutputTokens,
              maxSteps,
              principal,
              record,
              route,
            });
          }
        );
      } catch (error) {
        await authority.release("Agent run failed to launch");
        throw error;
      }

      const { id, result } = launched;
      liveRecord = this.#ensureLive(id, {
        delegatedGrantIds: authority.delegatedGrantIds,
        model: route.model,
        permits: authority.permits,
        provider: route.provider,
      });

      const retained = this.#recordReceipt(installationId, input.request, {
        execution: id,
        input: digest,
        runtimeInstanceId,
        status: "queued",
      });

      result
        .then(
          () => {
            retained.status = "complete";
          },
          (error: unknown) => {
            this.#handleRunFailure(id, retained, liveRecord, error);
          }
        )
        .finally(async () => {
          await authority.release("Agent run settled");
        });

      return {
        execution: id,
        retried: false,
        status: this.#execution.runs.get(id)?.status ?? "queued",
      };
    });
  }

  #existingReceipt(
    installationId: string,
    request: string,
    digest: string,
    runtimeInstanceId: string
  ): AgentRunStarted | undefined {
    const earlier = this.#execution.runs
      .list()
      .find(
        (run) =>
          run.correlation.agentRun === "1" &&
          run.correlation.installationId === installationId &&
          run.correlation.request === request
      );
    const receipts =
      this.#receipts.get(installationId) ?? new Map<string, StartReceipt>();
    this.#receipts.set(installationId, receipts);
    const receipt =
      receipts.get(request) ??
      (earlier
        ? {
            execution: earlier.id,
            input: earlier.correlation.input ?? "",
            runtimeInstanceId: earlier.correlation.runtimeInstanceId ?? "",
            status: earlier.status,
          }
        : undefined);
    if (!receipt) {
      return undefined;
    }
    receipts.set(request, receipt);
    if (receipt.runtimeInstanceId !== runtimeInstanceId) {
      throw new ModuleGatewayError(
        "unauthorized",
        "This request was started by an earlier run of this app"
      );
    }
    if (receipt.input !== digest) {
      throw new ModuleGatewayError(
        "invalid-input",
        "This request was already used to start a different agent run"
      );
    }
    return {
      execution: receipt.execution,
      retried: true,
      status:
        this.#execution.runs.get(receipt.execution)?.status ?? receipt.status,
    };
  }

  #recordReceipt(
    installationId: string,
    request: string,
    receipt: StartReceipt
  ): StartReceipt {
    const receipts =
      this.#receipts.get(installationId) ?? new Map<string, StartReceipt>();
    this.#receipts.set(installationId, receipts);
    receipts.set(request, receipt);
    return receipt;
  }

  async #acquireAuthority(input: {
    readonly authorize?: () => Promise<Permit | undefined>;
    readonly delegateCapabilities: readonly string[];
    readonly delegationId: string;
    readonly principal: ModulePrincipal;
  }) {
    const permits: Permit[] = [];
    const delegatedGrantIds: GrantId[] = [];
    const controller = new AbortController();
    const unlinks: (() => void)[] = [];

    const release = async (reason: string) => {
      for (const unlink of unlinks.splice(0)) {
        unlink();
      }
      for (const permit of permits.splice(0)) {
        permit.release();
      }
      if (this.#authorization !== undefined) {
        for (const grantId of delegatedGrantIds.splice(0)) {
          await this.#authorization
            .revoke({ grantId, kind: "grant" }, reason)
            .catch(() => undefined);
        }
      }
    };

    try {
      const rootPermit = await input.authorize?.();
      if (rootPermit !== undefined) {
        permits.push(rootPermit);
        unlinks.push(linkPermitToController(rootPermit, controller));
      }
      if (input.delegateCapabilities.length > 0) {
        const delegated = await this.#delegateCapabilities(
          input.principal,
          input.delegationId,
          input.delegateCapabilities
        );
        delegatedGrantIds.push(...delegated.grantIds);
        permits.push(...delegated.permits);
        for (const childPermit of delegated.permits) {
          unlinks.push(linkPermitToController(childPermit, controller));
        }
      }
    } catch (error) {
      await release("Agent run failed to initialize");
      throw error;
    }

    return { controller, delegatedGrantIds, permits, release };
  }

  async #executeAgentTurn(input: {
    readonly context: Parameters<Parameters<WorksExecution["launch"]>[2]>[0];
    readonly input: AgentRunInput;
    readonly maxOutputTokens: number;
    readonly maxSteps: number;
    readonly principal: ModulePrincipal;
    readonly record: LiveRunRecord;
    readonly route: { readonly model: string; readonly provider: string };
  }) {
    const { context, maxOutputTokens, maxSteps, principal, record, route } =
      input;
    const runId = context.run.id;
    this.#updateState(record, { status: "running" });
    context.progress({ model: route.model, steps: 0 });

    const session = await context.agents.session(
      {
        id: `works-agent-${runId}`,
        kind: "agent",
        model: route.model,
        prompt: input.input.system ?? "",
        provider: route.provider,
      },
      { maxTurns: maxSteps }
    );
    const stream = session.stream(input.input.prompt, {
      maxOutputTokens,
      signal: context.signal,
    });
    let assembled = "";
    let steps = 0;
    for await (const event of stream) {
      if (event.type === "text-delta") {
        assembled += event.delta;
        record.state = { ...record.state, text: assembled };
        this.#emit(record, {
          delta: event.delta,
          execution: runId,
          kind: "delta",
        });
      } else if (event.type === "tool-call") {
        steps += 1;
        record.state = { ...record.state, steps };
        context.progress({
          model: route.model,
          steps,
          toolName: event.name,
        });
        this.#emit(record, {
          execution: runId,
          kind: "step",
          step: steps,
          toolName: event.name,
        });
      } else if (event.type === "error") {
        throw event.error;
      }
    }
    const [, streamedText, rawUsage] = await Promise.all([
      stream.message,
      stream.text,
      stream.usage,
    ]);
    const usage = normalizeUsage(rawUsage);
    this.#budget.record(
      principal.installationId,
      principal.runtimeInstanceId,
      usage
    );
    const finalText = streamedText || assembled;
    this.#updateState(record, {
      status: "complete",
      steps: Math.max(steps, 1),
      text: finalText,
      usage,
    });
    return {
      model: route.model,
      provider: route.provider,
      steps: record.state.steps,
      text: finalText,
      usage,
    };
  }

  #handleRunFailure(
    id: string,
    retained: StartReceipt,
    liveRecord: LiveRunRecord | undefined,
    error: unknown
  ): void {
    const settled = this.#execution.runs.get(id);
    const nextStatus = settled?.status ?? "failed";
    retained.status = nextStatus;
    if (liveRecord && !isSettled(liveRecord.state.status)) {
      const message = error instanceof Error ? error.message : String(error);
      this.#updateState(liveRecord, {
        error: settled?.error
          ? {
              code: settled.error.code,
              ...(settled.error.message === undefined
                ? {}
                : { message: settled.error.message }),
            }
          : { code: nextStatus, message },
        status: nextStatus,
      });
    }
  }

  async *stream(
    principal: ModulePrincipal,
    id: string,
    signal: AbortSignal
  ): AsyncGenerator<AgentStreamEvent, void> {
    const run = this.#owned(principal, id);
    const live = this.#live.get(id);
    const snapshot = live?.state ?? this.#stateFromRun(run);
    yield { kind: "snapshot", ...snapshot };
    if (isSettled(snapshot.status) || !live) {
      return;
    }

    const queue: AgentStreamEvent[] = [];
    let wake: (() => void) | undefined;
    let ended = false;

    const finish = () => {
      ended = true;
      wake?.();
    };
    const onEvent = (event: AgentStreamEvent) => {
      queue.push(event);
      if (event.kind === "status" && isSettled(event.status)) {
        ended = true;
      }
      wake?.();
    };

    live.listeners.add(onEvent);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted || isSettled(live.state.status)) {
      finish();
    }

    try {
      for (;;) {
        while (queue.length > 0) {
          const event = queue.shift();
          if (event !== undefined) {
            yield event;
            if (event.kind === "status" && isSettled(event.status)) {
              return;
            }
          }
        }
        if (ended) {
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    } finally {
      live.listeners.delete(onEvent);
      signal.removeEventListener("abort", finish);
    }
  }

  async cancel(
    principal: ModulePrincipal,
    id: string
  ): Promise<{ readonly status: ExecutionStatus }> {
    const run = this.#owned(principal, id);
    if (!isSettled(run.status)) {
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
    this.#budget.clearInstallation(installationId);
  }

  shutdown(): Promise<void> {
    return this.#cancelOpen(() => true);
  }

  async #delegateCapabilities(
    principal: ModulePrincipal,
    delegationId: string,
    capabilities: readonly string[]
  ): Promise<{
    readonly grantIds: readonly GrantId[];
    readonly permits: readonly Permit[];
  }> {
    if (this.#authorization === undefined) {
      throw denied(
        "Delegated capabilities require the Works authorization control plane"
      );
    }
    const parentPrincipal = moduleInstallationPrincipal(
      principal.installationId
    );
    const activeGrants = await this.#authorization.listGrants({
      action: MODULE_CAPABILITY_ACTION,
      principal: parentPrincipal,
      state: "active",
    });
    const delegatePrincipal: Principal = {
      id: `${principal.moduleId}:agent:${delegationId}`,
      kind: MODULE_DELEGATE_PRINCIPAL_KIND,
    };
    const grantIds: GrantId[] = [];
    const permits: Permit[] = [];

    for (const capability of capabilities) {
      const targetValue = normalizeCapabilityTarget(capability);
      const parentGrant = activeGrants.find(
        (grant) =>
          grant.canDelegate &&
          (grant.sessionId === undefined ||
            grant.sessionId === principal.runtimeInstanceId) &&
          targetCoveredByGrant(grant, targetValue)
      );
      if (parentGrant === undefined) {
        throw denied(
          `Capability "${capability}" cannot be delegated to this agent run (no active delegable grant)`
        );
      }
      const childGrant = await this.#authorization.grant({
        canDelegate: false,
        holder: { kind: "exact", principal: delegatePrincipal },
        issuer: parentPrincipal,
        parentIds: [parentGrant.id],
        reason: `Attenuated capability for agent run ${delegationId}`,
        requestedBy: parentPrincipal,
        scope: {
          action: MODULE_CAPABILITY_ACTION,
          ...(parentGrant.scope.constraintsDigest === undefined
            ? {}
            : { constraintsDigest: parentGrant.scope.constraintsDigest }),
          target: { kind: "exact", value: targetValue },
        },
        sessionId: principal.runtimeInstanceId,
      });
      grantIds.push(childGrant.id);

      const outcome = await this.#authorization.authorize(
        {
          action: MODULE_CAPABILITY_ACTION,
          ...(parentGrant.scope.constraintsDigest === undefined
            ? {}
            : { constraintsDigest: parentGrant.scope.constraintsDigest }),
          principal: delegatePrincipal,
          sessionId: principal.runtimeInstanceId,
          target: targetValue,
        },
        `agent:${delegationId}:cap:${targetValue}`,
        { openPending: false }
      );
      if (outcome.kind !== "permitted") {
        throw denied(
          outcome.kind === "denied"
            ? `Delegated capability "${capability}" is denied: ${outcome.reason}`
            : `Delegated capability "${capability}" is not approved`
        );
      }
      permits.push(outcome.permit);
    }

    return { grantIds, permits };
  }

  async #cancelOpen(matches: (run: ExecutionRun) => boolean) {
    const open = this.#execution.runs
      .list()
      .filter(
        (run) =>
          run.correlation.agentRun === "1" &&
          !isSettled(run.status) &&
          matches(run)
      );
    await Promise.all(
      open.map((run) => this.#execution.cancel(run.id).catch(() => undefined))
    );
  }

  #ensureLive(
    id: string,
    init: {
      readonly delegatedGrantIds: GrantId[];
      readonly model: string;
      readonly permits: Permit[];
      readonly provider: string;
    }
  ): LiveRunRecord {
    const existing = this.#live.get(id);
    if (existing) {
      return existing;
    }
    const created: LiveRunRecord = {
      delegatedGrantIds: init.delegatedGrantIds,
      listeners: new Set(),
      permits: init.permits,
      state: {
        error: null,
        execution: id,
        model: init.model,
        provider: init.provider,
        status: "queued",
        steps: 0,
        text: "",
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      },
    };
    this.#live.set(id, created);
    return created;
  }

  #updateState(record: LiveRunRecord, patch: Partial<AgentRunState>): void {
    record.state = { ...record.state, ...patch };
    this.#emit(record, { kind: "status", ...record.state });
  }

  #emit(record: LiveRunRecord, event: AgentStreamEvent): void {
    for (const listener of record.listeners) {
      listener(event);
    }
  }

  #owned(principal: ModulePrincipal, id: string): ExecutionRun {
    const run = this.#execution.runs.get(id);
    if (
      run?.correlation.agentRun !== "1" ||
      run.correlation.installationId !== principal.installationId ||
      run.correlation.runtimeInstanceId !== principal.runtimeInstanceId
    ) {
      throw unavailable();
    }
    return run;
  }

  #stateFromRun(run: ExecutionRun): AgentRunState {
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
      model: run.correlation.model || "unknown",
      provider: run.correlation.provider || "unknown",
      status: run.status,
      steps: 0,
      text: "",
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    };
  }
}
