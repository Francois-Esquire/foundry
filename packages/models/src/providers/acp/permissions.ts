import type { JsonRpcId } from "../harness/json-rpc";
import { nonEmpty, record } from "../harness/payload";
import type { PermitScope } from "../harness/permit-scope";
import type { DriverRun, ReportTool } from "../harness/tool-report";
import {
  type AcpToolCallLedger,
  parseAcpToolCall,
  resolveAcpToolName,
} from "./ledger";
import type { AcpConnection } from "./rpc";
import type { AcpPermissionOption, AcpPermissionToolCall } from "./types";

export function permissionOutcomeCancelled() {
  return { outcome: { outcome: "cancelled" as const } };
}

function pickOutcome(
  options: readonly AcpPermissionOption[],
  primaryKind: string,
  fallbackKind?: string
) {
  const option =
    options.find((entry) => entry.kind === primaryKind) ??
    (fallbackKind === undefined
      ? undefined
      : options.find((entry) => entry.kind === fallbackKind));
  return option === undefined
    ? permissionOutcomeCancelled()
    : { outcome: { optionId: option.optionId, outcome: "selected" as const } };
}

function parsePermissionRequest(
  params: Record<string, unknown>,
  fallbackId: JsonRpcId
) {
  const rawToolCall = record(params.toolCall);
  const options: AcpPermissionOption[] = [];
  for (const entry of Array.isArray(params.options) ? params.options : []) {
    const item = record(entry);
    const optionId = nonEmpty(item.optionId);
    if (optionId !== undefined) {
      options.push({
        kind: typeof item.kind === "string" ? item.kind : "other",
        name: typeof item.name === "string" ? item.name : optionId,
        optionId,
      });
    }
  }
  return {
    options,
    title: nonEmpty(params.title) ?? nonEmpty(rawToolCall.title),
    toolCall: parseAcpToolCall(
      rawToolCall,
      nonEmpty(rawToolCall.toolCallId) ?? String(fallbackId)
    ),
  };
}

export interface HandleAcpPermissionOptions {
  readonly connection: AcpConnection;
  readonly drainUpdates: () => Promise<void>;
  readonly id: JsonRpcId;
  readonly isSettled: () => boolean;
  readonly ledger: AcpToolCallLedger;
  readonly onDeferredInterrupt: (toolCallId: string, message: string) => void;
  readonly onPermitAbort: () => void;
  readonly params: Record<string, unknown>;
  readonly permits: PermitScope;
  readonly recordStep: (
    call: { input: unknown; toolCallId: string; toolName: string },
    options?: { readonly deduplicate?: boolean }
  ) => Promise<boolean>;
  readonly registerPendingReply: (id: JsonRpcId) => () => boolean;
  readonly report: ReportTool;
  readonly run: DriverRun;
  readonly signal: AbortSignal;
}

async function authorizeNativeToolCall(
  options: HandleAcpPermissionOptions,
  toolCall: AcpPermissionToolCall,
  permissionOptions: readonly AcpPermissionOption[],
  title: string | undefined,
  deny: (
    target: AcpPermissionToolCall,
    reason: string,
    payload: unknown
  ) => Promise<void>,
  reply: (payload: unknown) => Promise<void>
): Promise<void> {
  const toolName = resolveAcpToolName(toolCall);
  const input = toolCall.rawInput ?? {};
  const denyOutcome = pickOutcome(
    permissionOptions,
    "reject_once",
    "reject_always"
  );
  if (toolName === undefined) {
    await deny(
      toolCall,
      "ACP permission request omitted tool identity.",
      denyOutcome
    );
    return;
  }
  if (
    !(await options.recordStep(
      { input, toolCallId: toolCall.toolCallId, toolName },
      { deduplicate: true }
    ))
  ) {
    await reply(permissionOutcomeCancelled());
    return;
  }
  const decision = await options.run.permission({
    input,
    sessionId: options.run.sessionId,
    signal: options.signal,
    ...(title === undefined ? {} : { title }),
    toolCallId: toolCall.toolCallId,
    toolName,
  });
  if (options.isSettled() || options.signal.aborted) {
    if (decision.behavior === "allow") {
      decision.release?.();
    }
    await reply(permissionOutcomeCancelled());
    return;
  }
  if (decision.behavior === "deny") {
    if (decision.deferred === true && decision.interrupt === true) {
      await reply(permissionOutcomeCancelled());
      options.onDeferredInterrupt(toolCall.toolCallId, decision.message);
      return;
    }
    await deny(toolCall, decision.message, denyOutcome);
    return;
  }
  if (decision.updatedInput !== undefined) {
    decision.release?.();
    await deny(
      toolCall,
      "Native ACP tools cannot replace approved input.",
      denyOutcome
    );
    return;
  }
  const allowOptionId = permissionOptions.find(
    (entry) => entry.kind === "allow_once"
  )?.optionId;
  if (allowOptionId === undefined) {
    decision.release?.();
    await deny(
      toolCall,
      "Native ACP tool offered no single-use allow option.",
      denyOutcome
    );
    return;
  }
  const held = options.permits.hold(toolCall.toolCallId, decision, {
    onAbort: options.onPermitAbort,
  });
  await reply(
    held
      ? { outcome: { optionId: allowOptionId, outcome: "selected" as const } }
      : permissionOutcomeCancelled()
  );
}

export async function handleAcpPermissionRequest(
  options: HandleAcpPermissionOptions
): Promise<void> {
  const claimReply = options.registerPendingReply(options.id);
  const reply = async (payload: unknown) => {
    if (claimReply()) {
      await options.connection.respond(options.id, payload);
    }
  };
  await options.drainUpdates();
  if (options.isSettled() || options.signal.aborted) {
    await reply(permissionOutcomeCancelled());
    return;
  }
  const parsed = parsePermissionRequest(options.params, options.id);
  const deny = async (
    target: AcpPermissionToolCall,
    reason: string,
    payload: unknown
  ) => {
    options.ledger.markDenied(target.toolCallId);
    await options.report({
      input: target.rawInput ?? {},
      outcome: "denied",
      reason,
      toolCallId: target.toolCallId,
      toolName: resolveAcpToolName(target) ?? "unknown",
    });
    await reply(payload);
  };
  const evaluation = options.ledger.evaluatePermission(
    parsed.toolCall,
    new Set(Object.keys(options.run.tools ?? {}))
  );
  if (evaluation.action === "deny") {
    await deny(
      evaluation.toolCall,
      evaluation.reason,
      evaluation.outcome === "deny"
        ? pickOutcome(parsed.options, "reject_once", "reject_always")
        : permissionOutcomeCancelled()
    );
    return;
  }
  if (evaluation.action === "allow-foundry-hop") {
    await reply(pickOutcome(parsed.options, "allow_once", "allow_always"));
    return;
  }
  await authorizeNativeToolCall(
    options,
    evaluation.toolCall,
    parsed.options,
    parsed.title ?? evaluation.toolCall.title,
    deny,
    reply
  );
}
