import { covers } from "@foundry/authorization";
import type { HarnessPermissionProfile } from "@foundry/core/agents";
import type {
  GenerateTextResult,
  GenericToolApprovalFunction,
  ModelMessage,
  Output,
  StreamTextResult,
  TextStreamPart,
  Tool,
  ToolExecutionOptions,
  ToolSet,
  TypedToolCall,
} from "ai";
import { isDeepEqualData } from "ai";
import { z } from "zod";
import { type ResumedApproval, signToolApproval } from "./approvals";
import {
  createDenialLog,
  createToolDenial,
  type DenialLog,
  type ToolDenial,
} from "./denials";
import {
  acquireCheckpoint,
  authorizeNow,
  type CheckpointOutcome,
  type HarnessPermissionSettings,
} from "./permission";
import { isHarnessQuestionTool } from "./question";
import type { StreamPart } from "./stream-transform";
import { keepToolOutput } from "./tool-output";
import type {
  AgentIdentity,
  AgentInvocationContext,
  HarnessToolRegistration,
  RegisteredToolCall,
} from "./tool-registration";
import {
  authorityAccessRequest,
  registerToolCall,
  registrationsOf,
} from "./tool-registration";

const TURN_PERMIT_STATE = Symbol("foundry.agents.turn-permit-state");
const DEFAULT_COMPILER_PROFILE: HarnessPermissionProfile = {
  allowedTools: [],
  disallowedTools: [],
  maxSteps: 20,
  mode: "attended",
  unresolved: "ask",
};

export interface TurnPermitState {
  readonly approvedToolCalls: ReadonlyMap<string, ResumedApproval>;
  readonly denials: DenialLog;
  ended: boolean;
  readonly pendingApprovals: Map<string, string>;
  readonly refusedToolCalls: ReadonlyMap<string, string>;
  readonly signal?: AbortSignal;
  readonly toolCallIds: Set<string>;
}

export const createTurnPermitState = (options?: {
  readonly approvedToolCalls?: ReadonlyMap<string, ResumedApproval>;
  readonly denials?: DenialLog;
  readonly refusedToolCalls?: ReadonlyMap<string, string>;
  readonly signal?: AbortSignal;
}): TurnPermitState => ({
  approvedToolCalls: options?.approvedToolCalls ?? new Map(),
  denials: options?.denials ?? createDenialLog(),
  ended: false,
  pendingApprovals: new Map(),
  refusedToolCalls: options?.refusedToolCalls ?? new Map(),
  ...(options?.signal === undefined ? {} : { signal: options.signal }),
  toolCallIds: new Set(),
});

export const attachTurnPermitState = (
  runtimeContext: unknown,
  state: TurnPermitState
): Record<PropertyKey, unknown> => ({
  ...(typeof runtimeContext === "object" && runtimeContext !== null
    ? (runtimeContext as Record<PropertyKey, unknown>)
    : {}),
  [TURN_PERMIT_STATE]: state,
});

const readTurnPermitState = (
  runtimeContext: unknown
): TurnPermitState | undefined =>
  typeof runtimeContext === "object" && runtimeContext !== null
    ? ((runtimeContext as Record<PropertyKey, unknown>)[TURN_PERMIT_STATE] as
        | TurnPermitState
        | undefined)
    : undefined;

export type ToolCompilerDeps = Omit<
  HarnessPermissionSettings,
  "profile" | "skipProfileGrants"
> &
  AgentIdentity & { profile?: HarnessPermissionProfile };

type ToolCallContext = Omit<AgentInvocationContext, keyof AgentIdentity>;

export interface CompiledTools {
  registrationFor: (
    toolName: string,
    input: unknown,
    call: ToolCallContext
  ) => RegisteredToolCall | undefined;
  releasePendingPermits: (toolCallIds?: ReadonlySet<string>) => void;
  toolApproval: GenericToolApprovalFunction<
    ToolSet,
    Record<string, unknown>,
    unknown
  >;
  tools: ToolSet;
}

interface StashedPermit {
  readonly hasUpdatedInput: boolean;
  readonly inputSnapshot?: unknown;
  readonly release: () => void;
  readonly signal: AbortSignal;
  readonly toolName?: string;
  readonly updatedInput?: unknown;
}

const registeredCallFor = <TInput>(
  registration: HarnessToolRegistration,
  input: TInput,
  deps: ToolCompilerDeps,
  call: ToolCallContext
): RegisteredToolCall<TInput> => {
  const identity: AgentIdentity = {
    agentGeneration: deps.agentGeneration,
    agentId: deps.agentId,
    sessionId: deps.sessionId,
  };
  return registerToolCall({
    ...identity,
    capability: registration.capability(input, { ...identity, ...call }),
    effectLocation:
      registration.effectLocation ??
      (registration.tool.execute ? "runtime" : "host"),
    input,
    source: registration.source,
    toolCallId: call.toolCallId,
    toolName: registration.name,
  });
};

const requestFor = (
  call: RegisteredToolCall,
  deps: Pick<
    ToolCompilerDeps,
    "agentGeneration" | "agentId" | "authoritySessionId" | "principalAttributes"
  >
) => authorityAccessRequest(deps, call);

async function resolveOriginalNeedsApproval(
  needsApproval: Tool["needsApproval"],
  input: unknown,
  options: { toolCallId: string; messages: ModelMessage[]; context: unknown }
): Promise<boolean> {
  if (needsApproval === null || needsApproval === undefined) {
    return false;
  }
  return typeof needsApproval === "boolean"
    ? needsApproval
    : await needsApproval(input, options);
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as Record<PropertyKey, unknown>)[Symbol.asyncIterator] ===
      "function"
  );
}

async function* streamWrappedIterable(
  iterable: AsyncIterable<unknown>,
  release: () => void,
  toolName: string,
  toolCallId: string
): AsyncGenerator<unknown, void, undefined> {
  try {
    let lastOutput: unknown;
    let yielded = false;
    for await (const output of iterable) {
      lastOutput = output;
      yielded = true;
      yield output;
    }
    if (yielded) {
      keepToolOutput(lastOutput, toolName, toolCallId);
    }
  } finally {
    release();
  }
}

function compileTool(
  registration: HarnessToolRegistration,
  deps: ToolCompilerDeps,
  stashedPermits: Map<string, StashedPermit>
): Tool {
  const original = registration.tool;
  const originalExecute = original.execute;
  if (!originalExecute || isHarnessQuestionTool(original)) {
    return original;
  }

  const takeStashedPermit = (
    toolCallId: string,
    input: unknown
  ): StashedPermit | undefined => {
    const existing = stashedPermits.get(toolCallId);
    if (existing === undefined) {
      return undefined;
    }
    stashedPermits.delete(toolCallId);
    if (
      existing.toolName === registration.name &&
      isDeepEqualData(existing.inputSnapshot, input)
    ) {
      return existing;
    }
    existing.release();
    return undefined;
  };

  const authorizeUncachedCall = async (
    input: unknown,
    options: ToolExecutionOptions<unknown>
  ): Promise<
    { readonly denied: ToolDenial } | { readonly stashed: StashedPermit }
  > => {
    const call = registeredCallFor(registration, input, deps, {
      experimentalContext: options.context,
      messages: options.messages,
      toolCallId: options.toolCallId,
    });
    const accessRequest = requestFor(call, deps);
    const decision = await deps.authorization.check(accessRequest);
    if (decision.kind === "deny") {
      return { denied: createToolDenial(decision.reason) };
    }
    if (
      decision.kind === "ask" ||
      (await resolveOriginalNeedsApproval(original.needsApproval, input, {
        context: options.context,
        messages: options.messages,
        toolCallId: options.toolCallId,
      }))
    ) {
      return {
        denied: createToolDenial("Approval required but not yet resolved."),
      };
    }
    const authorized = await authorizeNow(
      deps.authorization,
      accessRequest,
      call.invocationId,
      { signal: options.abortSignal }
    );
    if (authorized.kind !== "allow") {
      return {
        denied: createToolDenial(
          authorized.kind === "deny"
            ? authorized.reason
            : "Approval required but not yet resolved."
        ),
      };
    }
    return {
      stashed: {
        hasUpdatedInput: false,
        release: () => authorized.permit.release(),
        signal: authorized.permit.signal,
      },
    };
  };

  const finalizeReady = (
    stashed: StashedPermit,
    input: unknown,
    options: ToolExecutionOptions<unknown>
  ): {
    readonly abortSignal: AbortSignal;
    readonly effectiveInput: unknown;
    readonly release: () => void;
  } => {
    const abortSignal =
      options.abortSignal === undefined
        ? stashed.signal
        : AbortSignal.any([options.abortSignal, stashed.signal]);
    if (abortSignal.aborted) {
      stashed.release();
      throw abortSignal.reason;
    }
    return {
      abortSignal,
      effectiveInput: stashed.hasUpdatedInput ? stashed.updatedInput : input,
      release: stashed.release,
    };
  };

  const prepareCall = async (
    input: unknown,
    options: ToolExecutionOptions<unknown>
  ): Promise<
    | { readonly denied: ToolDenial }
    | {
        readonly abortSignal: AbortSignal;
        readonly effectiveInput: unknown;
        readonly release: () => void;
      }
  > => {
    let stashed = takeStashedPermit(options.toolCallId, input);
    if (stashed === undefined) {
      const acquired = await authorizeUncachedCall(input, options);
      if ("denied" in acquired) {
        return acquired;
      }
      ({ stashed } = acquired);
    }
    return finalizeReady(stashed, input, options);
  };

  const finishOutput = async (
    rawOutput: unknown,
    release: () => void,
    toolCallId: string
  ): Promise<unknown> => {
    try {
      const output = await rawOutput;
      if (isAsyncIterable(output)) {
        let lastOutput: unknown;
        let yielded = false;
        for await (const chunk of output) {
          lastOutput = chunk;
          yielded = true;
        }
        if (yielded) {
          keepToolOutput(lastOutput, registration.name, toolCallId);
        }
        return lastOutput;
      }
      keepToolOutput(output, registration.name, toolCallId);
      return output;
    } finally {
      release();
    }
  };

  const execute = (
    input: unknown,
    options: ToolExecutionOptions<unknown>
  ): Promise<unknown> | AsyncIterable<unknown> => {
    const stashed = takeStashedPermit(options.toolCallId, input);
    if (stashed !== undefined) {
      let ready: ReturnType<typeof finalizeReady>;
      try {
        ready = finalizeReady(stashed, input, options);
      } catch (error) {
        return Promise.reject(error);
      }
      let rawOutput: unknown;
      try {
        rawOutput = originalExecute(ready.effectiveInput, {
          ...options,
          abortSignal: ready.abortSignal,
        });
      } catch (error) {
        ready.release();
        return Promise.reject(error);
      }
      if (isAsyncIterable(rawOutput)) {
        return streamWrappedIterable(
          rawOutput,
          ready.release,
          registration.name,
          options.toolCallId
        );
      }
      return finishOutput(rawOutput, ready.release, options.toolCallId);
    }
    return (async () => {
      const ready = await prepareCall(input, options);
      if ("denied" in ready) {
        return ready.denied;
      }
      let rawOutput: unknown;
      try {
        rawOutput = originalExecute(ready.effectiveInput, {
          ...options,
          abortSignal: ready.abortSignal,
        });
      } catch (error) {
        ready.release();
        throw error;
      }
      return await finishOutput(rawOutput, ready.release, options.toolCallId);
    })();
  };

  const streamingExecute = async function* (
    input: unknown,
    options: ToolExecutionOptions<unknown>
  ): AsyncGenerator<unknown, void, undefined> {
    const ready = await prepareCall(input, options);
    if ("denied" in ready) {
      yield ready.denied;
      return;
    }
    let rawOutput: unknown;
    try {
      rawOutput = originalExecute(ready.effectiveInput, {
        ...options,
        abortSignal: ready.abortSignal,
      });
    } catch (error) {
      ready.release();
      throw error;
    }
    if (isAsyncIterable(rawOutput)) {
      yield* streamWrappedIterable(
        rawOutput,
        ready.release,
        registration.name,
        options.toolCallId
      );
      return;
    }
    yield await finishOutput(rawOutput, ready.release, options.toolCallId);
  };

  const { needsApproval: _needsApproval, ...toolRest } = original;
  return {
    ...toolRest,
    contextSchema: original.contextSchema ?? z.custom<unknown>(),
    execute:
      Object.prototype.toString.call(originalExecute) ===
      "[object AsyncGeneratorFunction]"
        ? streamingExecute
        : execute,
  };
}

export function compileTools(
  tools: ToolSet,
  deps: ToolCompilerDeps
): CompiledTools {
  const registrations = registrationsOf(tools, "declared");
  const byName = new Map(registrations.map((r) => [r.name, r]));
  const stashedPermits = new Map<string, StashedPermit>();
  const checkpointSettings: HarnessPermissionSettings = {
    ...deps,
    profile: deps.profile ?? DEFAULT_COMPILER_PROFILE,
  };
  const compiledTools: ToolSet = {};
  for (const registration of registrations) {
    compiledTools[registration.name] = compileTool(
      registration,
      deps,
      stashedPermits
    );
  }

  const releasePendingPermits: CompiledTools["releasePendingPermits"] = (
    toolCallIds
  ) => {
    const targets = toolCallIds ?? [...stashedPermits.keys()];
    for (const id of targets) {
      const stashed = stashedPermits.get(id);
      if (stashed !== undefined) {
        stashedPermits.delete(id);
        stashed.release();
      }
    }
  };

  const acquireOutcome = async (
    registration: HarnessToolRegistration,
    toolCall: TypedToolCall<ToolSet>,
    messages: ModelMessage[],
    toolContext: unknown,
    turnState: TurnPermitState | undefined
  ): Promise<CheckpointOutcome> => {
    const call = registeredCallFor(registration, toolCall.input, deps, {
      experimentalContext: toolContext,
      messages,
      toolCallId: toolCall.toolCallId,
    });
    const resumed = turnState?.approvedToolCalls.get(toolCall.toolCallId);
    if (resumed !== undefined) {
      const accessRequest = requestFor(call, deps);
      if (
        resumed.toolName !== registration.name ||
        !isDeepEqualData(resumed.inputSnapshot, toolCall.input) ||
        !covers(resumed.scope, accessRequest, "allow")
      ) {
        return {
          kind: "deny",
          reason: "Pending approval scope does not match this tool call.",
        };
      }
      const authorized = await authorizeNow(
        deps.authorization,
        accessRequest,
        call.invocationId,
        {
          idempotent: true,
          signal: turnState?.signal,
        }
      );
      return authorized.kind === "allow"
        ? { hasUpdatedInput: false, kind: "allow", permit: authorized.permit }
        : {
            kind: "deny",
            reason:
              authorized.kind === "deny"
                ? authorized.reason
                : "Approval required but not yet resolved.",
          };
    }
    const rawNeedsApproval = registration.tool.needsApproval;
    const needsApproval =
      rawNeedsApproval !== undefined && rawNeedsApproval !== false
        ? (input: unknown) =>
            resolveOriginalNeedsApproval(rawNeedsApproval, input, {
              context: toolContext,
              messages,
              toolCallId: toolCall.toolCallId,
            })
        : undefined;
    return await acquireCheckpoint(checkpointSettings, {
      allowInputRewrite: registration.tool.execute !== undefined,
      capability: call.capability,
      input: call.input,
      ...(needsApproval === undefined ? {} : { needsApproval }),
      pauseOnAsk: true,
      resolveCapability: (updatedInput: unknown) =>
        registration.capability(updatedInput, {
          agentGeneration: deps.agentGeneration,
          agentId: deps.agentId,
          experimentalContext: toolContext,
          messages,
          sessionId: deps.sessionId,
          toolCallId: toolCall.toolCallId,
        }),
      sessionId: call.sessionId,
      signal: turnState?.signal ?? new AbortController().signal,
      source: call.source,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
    });
  };

  const toolApproval: CompiledTools["toolApproval"] = async ({
    messages,
    runtimeContext,
    toolCall,
    toolsContext,
  }) => {
    const registration = byName.get(toolCall.toolName);
    if (
      registration === undefined ||
      isHarnessQuestionTool(registration.tool)
    ) {
      return { type: "not-applicable" };
    }
    const toolContext = toolsContext?.[registration.name];
    const turnState = readTurnPermitState(runtimeContext);
    const refusedReason = turnState?.refusedToolCalls.get(toolCall.toolCallId);
    if (refusedReason !== undefined) {
      turnState?.denials.record(toolCall.toolCallId, refusedReason);
      return { reason: refusedReason, type: "denied" };
    }
    const outcome = await acquireOutcome(
      registration,
      toolCall,
      messages,
      toolContext,
      turnState
    );
    const settled = registration.tool.execute
      ? settleToolApprovalOutcome(
          outcome,
          toolCall,
          registration.name,
          turnState,
          (permit) => {
            stashedPermits.get(toolCall.toolCallId)?.release();
            stashedPermits.set(toolCall.toolCallId, permit);
            turnState?.toolCallIds.add(toolCall.toolCallId);
          }
        )
      : settleHostToolOutcome(outcome, toolCall, turnState);
    if (settled.type === "denied") {
      turnState?.denials.record(toolCall.toolCallId, settled.reason);
    }
    return settled;
  };

  return {
    registrationFor: (toolName, input, call) => {
      const registration = byName.get(toolName);
      return registration
        ? registeredCallFor(registration, input, deps, call)
        : undefined;
    },
    releasePendingPermits,
    toolApproval,
    tools: compiledTools,
  };
}

function settleHostToolOutcome(
  outcome: CheckpointOutcome,
  toolCall: TypedToolCall<ToolSet>,
  turnState: TurnPermitState | undefined
):
  | { readonly reason: string; readonly type: "denied" }
  | { readonly reason?: string; readonly type: "user-approval" }
  | { readonly type: "not-applicable" } {
  if (outcome.kind === "deny") {
    return { reason: outcome.reason, type: "denied" };
  }
  if (outcome.kind === "ask") {
    turnState?.pendingApprovals.set(
      toolCall.toolCallId,
      outcome.pendingGrant.id
    );
    return outcome.reason === undefined
      ? { type: "user-approval" }
      : { reason: outcome.reason, type: "user-approval" };
  }
  outcome.permit.release();
  if (outcome.hasUpdatedInput) {
    return {
      reason: "Host-executed tools cannot apply approval hook input rewrites.",
      type: "denied",
    };
  }
  if (turnState?.ended === true || turnState?.signal?.aborted === true) {
    return { reason: "Turn ended before tool execution.", type: "denied" };
  }
  return { type: "not-applicable" };
}

function settleToolApprovalOutcome(
  outcome: CheckpointOutcome,
  toolCall: TypedToolCall<ToolSet>,
  toolName: string,
  turnState: TurnPermitState | undefined,
  stash: (permit: StashedPermit) => void
):
  | { readonly reason: string; readonly type: "denied" }
  | { readonly reason?: string; readonly type: "user-approval" }
  | { readonly type: "not-applicable" } {
  if (outcome.kind === "deny") {
    return { reason: outcome.reason, type: "denied" };
  }
  if (outcome.kind === "ask") {
    turnState?.pendingApprovals.set(
      toolCall.toolCallId,
      outcome.pendingGrant.id
    );
    return outcome.reason === undefined
      ? { type: "user-approval" }
      : { reason: outcome.reason, type: "user-approval" };
  }
  if (turnState?.ended === true || turnState?.signal?.aborted === true) {
    outcome.permit.release();
    return { reason: "Turn ended before tool execution.", type: "denied" };
  }
  let inputSnapshot: unknown;
  try {
    inputSnapshot = structuredClone(toolCall.input);
  } catch {
    outcome.permit.release();
    return {
      reason: "Tool call input could not be isolated for authorization.",
      type: "denied",
    };
  }
  stash({
    hasUpdatedInput: outcome.hasUpdatedInput,
    inputSnapshot,
    release: () => outcome.permit.release(),
    signal: outcome.permit.signal,
    toolName,
    ...(outcome.hasUpdatedInput ? { updatedInput: outcome.updatedInput } : {}),
  });
  return { type: "not-applicable" };
}

async function remapApprovalPart<T extends Record<string, unknown>>(
  part: T,
  pendingApprovals?: ReadonlyMap<string, string>,
  approvalSecret?: string | Uint8Array,
  toolCalls?: ReadonlyMap<
    string,
    { readonly input: unknown; readonly toolName: string }
  >
): Promise<T> {
  const embedded = part.toolCall as
    | {
        readonly input: unknown;
        readonly toolCallId: string;
        readonly toolName: string;
      }
    | undefined;
  const toolCallId =
    embedded?.toolCallId ??
    (typeof part.toolCallId === "string" ? part.toolCallId : undefined);
  const approvalId =
    toolCallId === undefined ? undefined : pendingApprovals?.get(toolCallId);
  if (
    toolCallId === undefined ||
    approvalId === undefined ||
    approvalId === part.approvalId
  ) {
    return part;
  }
  const meta = embedded ?? toolCalls?.get(toolCallId);
  const signature =
    approvalSecret !== undefined &&
    typeof part.signature === "string" &&
    meta !== undefined
      ? await signToolApproval(approvalSecret, {
          approvalId,
          input: meta.input,
          toolCallId,
          toolName: meta.toolName,
        })
      : part.signature;
  return {
    ...part,
    approvalId,
    ...(signature === undefined ? {} : { signature }),
  };
}

async function remapApprovalList(
  items: unknown[],
  pendingApprovals: ReadonlyMap<string, string>,
  approvalSecret: string | Uint8Array | undefined,
  toolCalls: Map<string, { readonly input: unknown; readonly toolName: string }>
): Promise<void> {
  if (pendingApprovals.size === 0) {
    return;
  }
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i] as Record<string, unknown> | undefined;
    if (item?.type === "tool-call" && typeof item.toolCallId === "string") {
      toolCalls.set(item.toolCallId, {
        input: item.input,
        toolName: String(item.toolName ?? ""),
      });
    } else if (item?.type === "tool-approval-request") {
      items[i] = await remapApprovalPart(
        item,
        pendingApprovals,
        approvalSecret,
        toolCalls
      );
    }
  }
}

async function remapMessages(
  messages: readonly { readonly content: unknown; readonly role: string }[],
  pendingApprovals: ReadonlyMap<string, string>,
  approvalSecret: string | Uint8Array | undefined,
  toolCalls: Map<string, { readonly input: unknown; readonly toolName: string }>
): Promise<void> {
  for (const message of messages) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      await remapApprovalList(
        message.content as unknown[],
        pendingApprovals,
        approvalSecret,
        toolCalls
      );
    }
  }
}

export async function normalizeGenerateApprovals<OUTPUT extends Output.Output>(
  result: GenerateTextResult<ToolSet, Record<string, unknown>, OUTPUT>,
  pendingApprovals: ReadonlyMap<string, string>,
  approvalSecret?: string | Uint8Array
): Promise<void> {
  if (pendingApprovals.size === 0) {
    return;
  }
  const toolCalls = new Map<
    string,
    { readonly input: unknown; readonly toolName: string }
  >();
  await remapApprovalList(
    result.content as unknown[],
    pendingApprovals,
    approvalSecret,
    toolCalls
  );
  for (const step of result.steps) {
    await remapApprovalList(
      step.content as unknown[],
      pendingApprovals,
      approvalSecret,
      toolCalls
    );
  }
  await remapMessages(
    [
      ...result.steps.flatMap((step) => step.response.messages),
      ...result.response.messages,
    ],
    pendingApprovals,
    approvalSecret,
    toolCalls
  );
}

export function normalizeStreamResult<OUTPUT extends Output.Output>(
  result: StreamTextResult<ToolSet, Record<string, unknown>, OUTPUT>,
  pendingApprovals: ReadonlyMap<string, string>,
  approvalSecret?: string | Uint8Array
): StreamTextResult<ToolSet, Record<string, unknown>, OUTPUT> {
  const toolCalls = new Map<
    string,
    { readonly input: unknown; readonly toolName: string }
  >();
  return new Proxy(result, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === "content") {
        return Promise.resolve(value as PromiseLike<unknown[]>).then(
          async (items) => {
            await remapApprovalList(
              items,
              pendingApprovals,
              approvalSecret,
              toolCalls
            );
            return items;
          }
        );
      }
      if (prop === "steps") {
        return Promise.resolve(
          value as PromiseLike<
            {
              readonly content: unknown[];
              readonly response: {
                readonly messages: readonly {
                  readonly content: unknown;
                  readonly role: string;
                }[];
              };
            }[]
          >
        ).then(async (steps) => {
          for (const step of steps) {
            await remapApprovalList(
              step.content,
              pendingApprovals,
              approvalSecret,
              toolCalls
            );
            await remapMessages(
              step.response.messages,
              pendingApprovals,
              approvalSecret,
              toolCalls
            );
          }
          return steps;
        });
      }
      if (prop === "response") {
        return Promise.resolve(
          value as PromiseLike<{
            readonly messages: readonly {
              readonly content: unknown;
              readonly role: string;
            }[];
          }>
        ).then(async (response) => {
          await remapMessages(
            response.messages,
            pendingApprovals,
            approvalSecret,
            toolCalls
          );
          return response;
        });
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export async function* withToolCallRegistration(
  stream: AsyncIterable<TextStreamPart<ToolSet>>,
  registrationFor: CompiledTools["registrationFor"],
  call: Omit<ToolCallContext, "toolCallId">,
  pendingApprovals?: ReadonlyMap<string, string>,
  approvalSecret?: string | Uint8Array
): AsyncIterable<StreamPart> {
  const register = ({ input, toolCallId, toolName }: TypedToolCall<ToolSet>) =>
    registrationFor(toolName, input, { ...call, toolCallId });
  for await (const part of stream) {
    if (part.type === "tool-approval-request") {
      const remapped = await remapApprovalPart(
        part,
        pendingApprovals,
        approvalSecret
      );
      const registration = register(remapped.toolCall);
      yield registration
        ? {
            ...remapped,
            agentGeneration: registration.agentGeneration,
            agentId: registration.agentId,
            capability: registration.capability,
          }
        : remapped;
    } else if (part.type === "tool-call") {
      const registration = register(part);
      yield registration
        ? {
            ...part,
            provenance: {
              agentGeneration: registration.agentGeneration,
              agentId: registration.agentId,
              capability: registration.capability,
              effectLocation: registration.effectLocation,
              invocationId: registration.invocationId,
              sessionId: registration.sessionId,
              source: registration.source,
            },
          }
        : part;
    } else {
      yield part;
    }
  }
}
