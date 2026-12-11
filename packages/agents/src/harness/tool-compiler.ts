import type {
  AccessRequest,
  Authorization,
  Outcome,
} from "@foundry/authorization";
import { AuthorizationDeniedError, covers } from "@foundry/authorization";
import type {
  HarnessPermissionCallback,
  HarnessPermissionResult,
} from "@foundry/core/agents";
import type { JsonValue } from "@foundry/lib/json";
import type {
  GenericToolApprovalFunction,
  ModelMessage,
  TextStreamPart,
  Tool,
  ToolExecutionOptions,
  ToolSet,
  TypedToolCall,
} from "ai";
import { isDeepEqualData } from "ai";
import { z } from "zod";
import {
  agentPrincipal,
  agentPrincipalMatcher,
  capabilityToAccessRequest,
  capabilityToScope,
  HOST_APPROVER,
} from "../authorization/authorization";
import type { Capability, ToolSource } from "../authorization/capability";
import { grantBelongsToAgent, verifyAuthenticPermit } from "./permission";
import { isHarnessQuestionTool } from "./question";
import type { StreamPart } from "./stream-transform";
import { keepToolOutput } from "./tool-output";
import type {
  AgentIdentity,
  AgentInvocationContext,
  HarnessToolRegistration,
  RegisteredToolCall,
  ToolEffectLocation,
} from "./tool-registration";
import { registrationsOf } from "./tool-registration";

const TURN_PERMIT_STATE = Symbol("foundry.agents.turn-permit-state");

export interface TurnPermitState {
  readonly deniedCalls: Map<string, string>;
  ended: boolean;
  readonly signal?: AbortSignal;
  readonly toolCallIds: Set<string>;
}

export function createTurnPermitState(signal?: AbortSignal): TurnPermitState {
  return {
    deniedCalls: new Map(),
    ended: false,
    ...(signal === undefined ? {} : { signal }),
    toolCallIds: new Set(),
  };
}

export function attachTurnPermitState(
  runtimeContext: unknown,
  state: TurnPermitState
): Record<PropertyKey, unknown> {
  const base =
    typeof runtimeContext === "object" && runtimeContext !== null
      ? (runtimeContext as Record<PropertyKey, unknown>)
      : {};
  return {
    ...base,
    [TURN_PERMIT_STATE]: state,
  };
}

function readTurnPermitState(
  runtimeContext: unknown
): TurnPermitState | undefined {
  if (typeof runtimeContext !== "object" || runtimeContext === null) {
    return undefined;
  }
  return (runtimeContext as Record<PropertyKey, unknown>)[TURN_PERMIT_STATE] as
    | TurnPermitState
    | undefined;
}

export interface ToolCompilerDeps extends AgentIdentity {
  authoritySessionId?: string;
  authorization: Authorization;
  ensureProfile?: (authoritySessionId: string) => Promise<void>;
  onDenied?: (toolCallId: string, reason: string) => void;
  permission?: HarnessPermissionCallback;
  principalAttributes?: Readonly<Record<string, JsonValue>>;
}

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

interface PolicyDeniedOutput {
  approved: false;
  reason: string;
}

interface StashedPermit {
  readonly hasUpdatedInput: boolean;
  readonly inputSnapshot?: unknown;
  readonly release: () => void;
  readonly signal: AbortSignal;
  readonly toolName?: string;
  readonly updatedInput?: unknown;
}

type CheckpointOutcome =
  | ({ readonly kind: "allow" } & StashedPermit)
  | { readonly kind: "ask"; readonly reason?: string }
  | { readonly kind: "deny"; readonly reason: string };

const deniedOutputs = new WeakMap<object, string>();

function deniedOutput(reason: string): PolicyDeniedOutput {
  const output: PolicyDeniedOutput = { approved: false, reason };
  deniedOutputs.set(output, reason);
  return output;
}

export function readDeniedOutputReason(output: unknown): string | undefined {
  if (typeof output !== "object" || output === null) {
    return undefined;
  }
  return deniedOutputs.get(output);
}

function deniedReasonOf(
  outcome: Exclude<Outcome, { kind: "permitted" }>
): string {
  return outcome.kind === "denied"
    ? outcome.reason
    : "Approval required but not yet resolved.";
}

export function deriveInvocationId(
  { agentId, sessionId }: AgentIdentity,
  toolCallId: string
): string {
  return `${agentId}:${sessionId}:${toolCallId}`;
}

export function registerToolCall<TInput>(
  args: Omit<RegisteredToolCall<TInput>, "invocationId">
): RegisteredToolCall<TInput> {
  return {
    ...args,
    invocationId: deriveInvocationId(args, args.toolCallId),
  };
}

function identityOf({
  agentGeneration,
  agentId,
  sessionId,
}: AgentIdentity): AgentIdentity {
  return { agentGeneration, agentId, sessionId };
}

function registrationEffectLocation(
  registration: HarnessToolRegistration
): ToolEffectLocation {
  return (
    registration.effectLocation ??
    (registration.tool.execute ? "runtime" : "host")
  );
}

function registeredCallFor<TInput>(
  registration: HarnessToolRegistration,
  input: TInput,
  deps: ToolCompilerDeps,
  call: ToolCallContext
): RegisteredToolCall<TInput> {
  const identity = identityOf(deps);
  return registerToolCall({
    ...identity,
    capability: registration.capability(input, { ...identity, ...call }),
    effectLocation: registrationEffectLocation(registration),
    input,
    source: registration.source,
    toolCallId: call.toolCallId,
    toolName: registration.name,
  });
}

export interface ToolAccessRequestArgs extends AgentIdentity {
  readonly authoritySessionId?: string;
  readonly capability: Capability;
  readonly input: unknown;
  readonly principalAttributes?: Readonly<Record<string, JsonValue>>;
  readonly tool: { readonly name: string; readonly source: ToolSource };
  readonly toolCallId: string;
}

export function toolAccessRequest(args: ToolAccessRequestArgs): AccessRequest {
  return capabilityToAccessRequest({
    agentGeneration: args.agentGeneration,
    agentId: args.agentId,
    capability: args.capability,
    input: args.input,
    invocationId: deriveInvocationId(args, args.toolCallId),
    ...(args.principalAttributes === undefined
      ? {}
      : { principalAttributes: args.principalAttributes }),
    sessionId: args.authoritySessionId ?? args.sessionId,
  });
}

function requestFor(
  call: RegisteredToolCall,
  authoritySessionId?: string,
  principalAttributes?: Readonly<Record<string, JsonValue>>
): AccessRequest {
  return toolAccessRequest({
    ...call,
    ...(authoritySessionId === undefined ? {} : { authoritySessionId }),
    ...(principalAttributes === undefined ? {} : { principalAttributes }),
    tool: { name: call.toolName, source: call.source },
  });
}

async function resolveOriginalNeedsApproval(
  needsApproval: Tool["needsApproval"],
  input: unknown,
  options: {
    toolCallId: string;
    messages: ModelMessage[];
    context: unknown;
  }
): Promise<boolean> {
  if (needsApproval === null || needsApproval === undefined) {
    return false;
  }
  if (typeof needsApproval === "boolean") {
    return needsApproval;
  }
  return await needsApproval(input, options);
}

function wasApprovalGrantedFor(
  toolCallId: string,
  messages: readonly ModelMessage[]
): boolean {
  const last = messages.at(-1);
  if (last?.role !== "tool" || !Array.isArray(last.content)) {
    return false;
  }
  const approvalIds = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) {
      continue;
    }
    for (const part of message.content) {
      if (
        part.type === "tool-approval-request" &&
        part.toolCallId === toolCallId
      ) {
        approvalIds.add(part.approvalId);
      }
    }
  }
  if (approvalIds.size === 0) {
    return false;
  }
  return last.content.some(
    (part) =>
      part.type === "tool-approval-response" &&
      part.approved &&
      approvalIds.has(part.approvalId)
  );
}

async function ensureResumedGrant(
  call: RegisteredToolCall,
  accessRequest: AccessRequest,
  authoritySessionId: string,
  deps: ToolCompilerDeps
): Promise<string | undefined> {
  try {
    const invocationGrants = (
      await deps.authorization.listGrants({
        invocationId: call.invocationId,
      })
    ).filter((grant) =>
      grantBelongsToAgent(grant, call.agentId, call.agentGeneration)
    );
    const existingPending = invocationGrants.find(
      (grant) => grant.state === "pending"
    );
    if (existingPending !== undefined) {
      if (!covers(existingPending.scope, accessRequest, "allow")) {
        return "Pending approval scope does not match this tool call.";
      }
      await deps.authorization.approve(existingPending.id, {
        approver: HOST_APPROVER,
        rootAuthority: true,
        usesRemaining: 1,
      });
      return undefined;
    }
    if (
      invocationGrants.some(
        (grant) =>
          grant.state === "denied" ||
          grant.state === "revoked" ||
          grant.state === "exhausted"
      )
    ) {
      return "Approval was denied or revoked.";
    }
    const pending = await deps.authorization.request({
      holder: agentPrincipalMatcher(call.agentId, call.agentGeneration),
      invocationId: call.invocationId,
      requestedBy: agentPrincipal(call.agentId, call.agentGeneration),
      scope: capabilityToScope(call.capability),
      sessionId: authoritySessionId,
      usesRemaining: 1,
    });
    await deps.authorization.approve(pending.id, {
      approver: HOST_APPROVER,
      rootAuthority: true,
    });
    return undefined;
  } catch (error) {
    if (error instanceof AuthorizationDeniedError) {
      return error.message;
    }
    throw error;
  }
}

async function authorizeResumedCall(
  call: RegisteredToolCall,
  accessRequest: AccessRequest,
  authoritySessionId: string,
  signal: AbortSignal | undefined,
  deps: ToolCompilerDeps
): Promise<CheckpointOutcome> {
  const decision = await deps.authorization.check(accessRequest);
  if (decision.kind === "deny") {
    return { kind: "deny", reason: decision.reason };
  }
  if (decision.kind === "ask") {
    const grantError = await ensureResumedGrant(
      call,
      accessRequest,
      authoritySessionId,
      deps
    );
    if (grantError !== undefined) {
      return { kind: "deny", reason: grantError };
    }
  }

  const outcome = await deps.authorization.authorize(
    accessRequest,
    call.invocationId,
    {
      openPending: false,
      ...(signal === undefined ? {} : { signal }),
    }
  );
  if (outcome.kind === "permitted") {
    return {
      hasUpdatedInput: false,
      kind: "allow",
      release: () => outcome.permit.release(),
      signal: outcome.permit.signal,
    };
  }
  return {
    kind: "deny",
    reason: deniedReasonOf(outcome),
  };
}

async function authorizeViaPermission(
  registration: HarnessToolRegistration,
  call: RegisteredToolCall,
  accessRequest: AccessRequest,
  options: {
    readonly context: unknown;
    readonly messages: ModelMessage[];
    readonly signal?: AbortSignal;
  },
  deps: ToolCompilerDeps,
  permission: HarnessPermissionCallback
): Promise<CheckpointOutcome> {
  const precheck = await deps.authorization.check(accessRequest);
  if (precheck.kind === "deny") {
    return { kind: "deny", reason: precheck.reason };
  }
  if (
    await resolveOriginalNeedsApproval(
      registration.tool.needsApproval,
      call.input,
      {
        context: options.context,
        messages: options.messages,
        toolCallId: call.toolCallId,
      }
    )
  ) {
    return { kind: "ask" };
  }

  const resolveCapability = (updatedInput: unknown) =>
    registration.capability(updatedInput, {
      ...identityOf(deps),
      experimentalContext: options.context,
      messages: options.messages,
      toolCallId: call.toolCallId,
    });

  const result = await permission({
    capability: call.capability,
    input: call.input,
    resolveCapability,
    sessionId: call.sessionId,
    signal: options.signal ?? new AbortController().signal,
    source: call.source,
    toolCallId: call.toolCallId,
    toolName: call.toolName,
  });
  if (result.behavior !== "allow") {
    if (result.deferred === true && result.interrupt === true) {
      return { kind: "ask", reason: result.message };
    }
    return { kind: "deny", reason: result.message };
  }

  const permit = await ensurePermitForPermission({
    call,
    deps,
    resolveCapability,
    result,
    signal: options.signal,
  });
  if ("reason" in permit) {
    return { kind: "deny", reason: permit.reason };
  }

  const effectiveInput = permit.hasUpdatedInput
    ? permit.updatedInput
    : call.input;

  if (
    permit.hasUpdatedInput &&
    typeof registration.tool.needsApproval === "function"
  ) {
    let needsAfterUpdate = false;
    try {
      needsAfterUpdate = await resolveOriginalNeedsApproval(
        registration.tool.needsApproval,
        structuredClone(effectiveInput),
        {
          context: options.context,
          messages: options.messages,
          toolCallId: call.toolCallId,
        }
      );
    } catch (error) {
      permit.release();
      throw error;
    }
    if (needsAfterUpdate) {
      permit.release();
      return {
        kind: "deny",
        reason: "Rewritten tool input requires explicit approval.",
      };
    }
  }

  return {
    hasUpdatedInput: permit.hasUpdatedInput,
    kind: "allow",
    release: permit.release,
    signal: permit.signal,
    ...(permit.hasUpdatedInput ? { updatedInput: permit.updatedInput } : {}),
  };
}

async function ensurePermitForPermission(args: {
  readonly call: RegisteredToolCall;
  readonly deps: ToolCompilerDeps;
  readonly resolveCapability: (updatedInput: unknown) => Capability;
  readonly result: Extract<HarnessPermissionResult, { behavior: "allow" }>;
  readonly signal?: AbortSignal;
}): Promise<
  | {
      readonly hasUpdatedInput: boolean;
      readonly release: () => void;
      readonly signal: AbortSignal;
      readonly updatedInput?: unknown;
    }
  | { readonly reason: string }
> {
  const authentic = verifyAuthenticPermit(
    args.result,
    args.deps.authorization,
    args.call.invocationId
  );
  if (authentic !== undefined) {
    return {
      hasUpdatedInput: authentic.hasUpdatedInput,
      release: () => authentic.permit.release(),
      signal: authentic.permit.signal,
      ...(authentic.hasUpdatedInput
        ? { updatedInput: authentic.updatedInput }
        : {}),
    };
  }

  const hasUpdatedInput = args.result.updatedInput !== undefined;
  const effectiveInput = hasUpdatedInput
    ? args.result.updatedInput
    : args.call.input;
  const effectiveCapability = hasUpdatedInput
    ? args.resolveCapability(effectiveInput)
    : args.call.capability;
  const effectiveRequest = toolAccessRequest({
    ...args.call,
    ...(args.deps.authoritySessionId === undefined
      ? {}
      : { authoritySessionId: args.deps.authoritySessionId }),
    capability: effectiveCapability,
    input: effectiveInput,
    ...(args.deps.principalAttributes === undefined
      ? {}
      : { principalAttributes: args.deps.principalAttributes }),
    tool: { name: args.call.toolName, source: args.call.source },
  });
  const outcome = await args.deps.authorization.authorize(
    effectiveRequest,
    args.call.invocationId,
    {
      idempotent: true,
      openPending: false,
      ...(args.signal === undefined ? {} : { signal: args.signal }),
    }
  );
  if (outcome.kind !== "permitted") {
    args.result.release?.();
    return { reason: deniedReasonOf(outcome) };
  }
  const customRelease = args.result.release;
  const customSignal = args.result.signal;
  return {
    hasUpdatedInput,
    release: () => {
      outcome.permit.release();
      customRelease?.();
    },
    signal:
      customSignal === undefined
        ? outcome.permit.signal
        : AbortSignal.any([outcome.permit.signal, customSignal]),
    ...(hasUpdatedInput ? { updatedInput: effectiveInput } : {}),
  };
}

async function authorizeCall(
  registration: HarnessToolRegistration,
  call: RegisteredToolCall,
  options: {
    readonly context: unknown;
    readonly messages: ModelMessage[];
    readonly signal?: AbortSignal;
  },
  deps: ToolCompilerDeps
): Promise<CheckpointOutcome> {
  const authoritySessionId = deps.authoritySessionId ?? call.sessionId;
  if (deps.ensureProfile !== undefined) {
    await deps.ensureProfile(authoritySessionId);
  }
  const accessRequest = requestFor(
    call,
    deps.authoritySessionId,
    deps.principalAttributes
  );

  if (wasApprovalGrantedFor(call.toolCallId, options.messages)) {
    return await authorizeResumedCall(
      call,
      accessRequest,
      authoritySessionId,
      options.signal,
      deps
    );
  }

  if (deps.permission !== undefined) {
    return await authorizeViaPermission(
      registration,
      call,
      accessRequest,
      options,
      deps,
      deps.permission
    );
  }

  const decision = await deps.authorization.check(accessRequest);
  if (decision.kind === "deny") {
    return { kind: "deny", reason: decision.reason };
  }
  if (decision.kind === "ask") {
    return { kind: "ask" };
  }
  if (
    await resolveOriginalNeedsApproval(
      registration.tool.needsApproval,
      call.input,
      {
        context: options.context,
        messages: options.messages,
        toolCallId: call.toolCallId,
      }
    )
  ) {
    return { kind: "ask" };
  }

  const outcome = await deps.authorization.authorize(
    accessRequest,
    call.invocationId,
    {
      openPending: false,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }
  );
  if (outcome.kind === "permitted") {
    return {
      hasUpdatedInput: false,
      kind: "allow",
      release: () => outcome.permit.release(),
      signal: outcome.permit.signal,
    };
  }
  return {
    kind: "deny",
    reason: deniedReasonOf(outcome),
  };
}

function combineAbortSignals(
  executionSignal: AbortSignal | undefined,
  permitSignal: AbortSignal
): AbortSignal {
  return executionSignal === undefined
    ? permitSignal
    : AbortSignal.any([executionSignal, permitSignal]);
}

function prepareExecution(
  input: unknown,
  options: ToolExecutionOptions<unknown>,
  stashed: StashedPermit
): {
  readonly abortSignal: AbortSignal;
  readonly effectiveInput: unknown;
} {
  return {
    abortSignal: combineAbortSignals(options.abortSignal, stashed.signal),
    effectiveInput: stashed.hasUpdatedInput ? stashed.updatedInput : input,
  };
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

  const callFor = (
    input: unknown,
    options: { toolCallId: string; messages: ModelMessage[]; context: unknown }
  ): RegisteredToolCall =>
    registeredCallFor(registration, input, deps, {
      experimentalContext: options.context,
      messages: options.messages,
      toolCallId: options.toolCallId,
    });

  const acquireForExecution = async (
    input: unknown,
    options: ToolExecutionOptions<unknown>
  ): Promise<
    | { readonly denied: PolicyDeniedOutput }
    | { readonly stashed: StashedPermit }
  > => {
    const existing = stashedPermits.get(options.toolCallId);
    if (existing !== undefined) {
      stashedPermits.delete(options.toolCallId);
      if (
        existing.toolName === registration.name &&
        isDeepEqualData(existing.inputSnapshot, input)
      ) {
        return { stashed: existing };
      }
      existing.release();
    }
    const call = callFor(input, options);
    const outcome = await authorizeCall(
      registration,
      call,
      {
        context: options.context,
        messages: options.messages,
        ...(options.abortSignal === undefined
          ? {}
          : { signal: options.abortSignal }),
      },
      deps
    );
    if (outcome.kind !== "allow") {
      const reason =
        outcome.reason ?? "Approval required but not yet resolved.";
      deps.onDenied?.(options.toolCallId, reason);
      return {
        denied: deniedOutput(reason),
      };
    }
    return { stashed: outcome };
  };

  const execute = async (
    input: unknown,
    options: ToolExecutionOptions<unknown>
  ): Promise<unknown> => {
    const acquired = await acquireForExecution(input, options);
    if ("denied" in acquired) {
      return acquired.denied;
    }
    const { stashed } = acquired;
    const { abortSignal, effectiveInput } = prepareExecution(
      input,
      options,
      stashed
    );
    try {
      if (abortSignal.aborted) {
        throw abortSignal.reason;
      }
      const output = await originalExecute(effectiveInput, {
        ...options,
        abortSignal,
      });
      keepToolOutput(output, registration.name, options.toolCallId);
      return output;
    } finally {
      stashed.release();
    }
  };

  const streamingExecute = async function* (
    input: unknown,
    options: ToolExecutionOptions<unknown>
  ): AsyncGenerator<unknown, void, undefined> {
    const acquired = await acquireForExecution(input, options);
    if ("denied" in acquired) {
      yield acquired.denied;
      return;
    }
    const { stashed } = acquired;
    const { abortSignal, effectiveInput } = prepareExecution(
      input,
      options,
      stashed
    );
    try {
      if (abortSignal.aborted) {
        throw abortSignal.reason;
      }
      let lastOutput: unknown;
      let yielded = false;
      for await (const output of originalExecute(effectiveInput, {
        ...options,
        abortSignal,
      }) as AsyncIterable<unknown>) {
        lastOutput = output;
        yielded = true;
        yield output;
      }
      if (yielded) {
        keepToolOutput(lastOutput, registration.name, options.toolCallId);
      }
    } finally {
      stashed.release();
    }
  };

  const streaming = isAsyncGeneratorFunction(originalExecute);
  const { needsApproval: _needsApproval, ...toolRest } = original;

  return {
    ...toolRest,
    contextSchema: original.contextSchema ?? z.custom<unknown>(),
    execute: streaming ? streamingExecute : execute,
  };
}

function isAsyncGeneratorFunction(fn: unknown): boolean {
  return (
    Object.prototype.toString.call(fn) === "[object AsyncGeneratorFunction]"
  );
}

export function compileTools(
  tools: ToolSet,
  deps: ToolCompilerDeps
): CompiledTools {
  return compileRegistrations(registrationsOf(tools, "declared"), deps);
}

function compileRegistrations(
  registrations: HarnessToolRegistration[],
  deps: ToolCompilerDeps
): CompiledTools {
  const byName = new Map(registrations.map((r) => [r.name, r]));
  const stashedPermits = new Map<string, StashedPermit>();
  const tools: ToolSet = {};
  for (const registration of registrations) {
    tools[registration.name] = compileTool(registration, deps, stashedPermits);
  }

  const stashPermit = (
    toolCallId: string,
    permit: StashedPermit,
    turnState?: TurnPermitState
  ) => {
    const previous = stashedPermits.get(toolCallId);
    if (previous !== undefined) {
      previous.release();
    }
    stashedPermits.set(toolCallId, permit);
    turnState?.toolCallIds.add(toolCallId);
  };

  const releasePendingPermits: CompiledTools["releasePendingPermits"] = (
    toolCallIds
  ) => {
    if (toolCallIds === undefined) {
      for (const stashed of stashedPermits.values()) {
        stashed.release();
      }
      stashedPermits.clear();
      return;
    }
    for (const toolCallId of toolCallIds) {
      const stashed = stashedPermits.get(toolCallId);
      if (stashed !== undefined) {
        stashedPermits.delete(toolCallId);
        stashed.release();
      }
    }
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
    if (!registration.tool.execute) {
      const needs = await resolveOriginalNeedsApproval(
        registration.tool.needsApproval,
        toolCall.input,
        {
          context: toolContext,
          messages,
          toolCallId: toolCall.toolCallId,
        }
      );
      return needs ? { type: "user-approval" } : { type: "not-applicable" };
    }

    const turnState = readTurnPermitState(runtimeContext);
    const call = registeredCallFor(registration, toolCall.input, deps, {
      experimentalContext: toolContext,
      messages,
      toolCallId: toolCall.toolCallId,
    });
    const outcome = await authorizeCall(
      registration,
      call,
      {
        context: toolContext,
        messages,
        ...(turnState?.signal === undefined
          ? {}
          : { signal: turnState.signal }),
      },
      deps
    );
    const settled = settleToolApprovalOutcome({
      input: toolCall.input,
      outcome,
      stash: (permit) => stashPermit(toolCall.toolCallId, permit, turnState),
      toolName: registration.name,
      turnState,
    });
    if (settled.type === "denied") {
      turnState?.deniedCalls.set(toolCall.toolCallId, settled.reason);
      deps.onDenied?.(toolCall.toolCallId, settled.reason);
    }
    return settled;
  };

  const registrationFor: CompiledTools["registrationFor"] = (
    toolName,
    input,
    call
  ) => {
    const registration = byName.get(toolName);
    if (!registration) {
      return;
    }
    return registeredCallFor(registration, input, deps, call);
  };

  return {
    registrationFor,
    releasePendingPermits,
    toolApproval,
    tools,
  };
}

function settleToolApprovalOutcome(args: {
  readonly input: unknown;
  readonly outcome: CheckpointOutcome;
  readonly stash: (permit: StashedPermit) => void;
  readonly toolName: string;
  readonly turnState: TurnPermitState | undefined;
}):
  | { readonly reason: string; readonly type: "denied" }
  | { readonly reason?: string; readonly type: "user-approval" }
  | { readonly type: "not-applicable" } {
  const { input, outcome, stash, toolName, turnState } = args;
  if (outcome.kind === "deny") {
    return { reason: outcome.reason, type: "denied" };
  }
  if (outcome.kind === "ask") {
    return outcome.reason === undefined
      ? { type: "user-approval" }
      : { reason: outcome.reason, type: "user-approval" };
  }
  if (turnState?.ended === true || turnState?.signal?.aborted === true) {
    outcome.release();
    return { reason: "Turn ended before tool execution.", type: "denied" };
  }
  const snapshot = cloneSnapshot(input);
  if (!snapshot.ok) {
    outcome.release();
    return {
      reason: "Tool call input could not be isolated for authorization.",
      type: "denied",
    };
  }
  stash({
    ...outcome,
    inputSnapshot: snapshot.value,
    toolName,
  });
  return { type: "not-applicable" };
}

function cloneSnapshot(
  value: unknown
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: structuredClone(value) };
  } catch {
    return { ok: false };
  }
}

export function withToolCallRegistration(
  stream: AsyncIterable<TextStreamPart<ToolSet>>,
  registrationFor: CompiledTools["registrationFor"],
  call: Omit<ToolCallContext, "toolCallId">
): AsyncIterable<StreamPart> {
  const register = ({ input, toolCallId, toolName }: TypedToolCall<ToolSet>) =>
    registrationFor(toolName, input, { ...call, toolCallId });
  return mapAsyncIterable(stream, (part): StreamPart => {
    if (part.type === "tool-approval-request") {
      const registration = register(part.toolCall);
      return registration
        ? {
            ...part,
            agentGeneration: registration.agentGeneration,
            agentId: registration.agentId,
            capability: registration.capability,
          }
        : part;
    }
    if (part.type !== "tool-call") {
      return part;
    }
    const registration = register(part);
    if (!registration) {
      return part;
    }
    return {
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
    };
  });
}

async function* mapAsyncIterable<T, U>(
  source: AsyncIterable<T>,
  fn: (item: T) => U
): AsyncIterable<U> {
  for await (const item of source) {
    yield fn(item);
  }
}
