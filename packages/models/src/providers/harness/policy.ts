import type {
  HarnessPolicyPreflightContext,
  HarnessPolicyRestriction,
  HarnessPolicyScope,
} from "@foundry/core/agents";

const NATIVE_BYPASS_SCOPES: readonly HarnessPolicyScope[] = [
  "*",
  "fs.read",
  "mcp.tool",
  "tool.call",
  "web.fetch",
].map((action) => ({ action, target: { kind: "any" } }));

export interface NativeBypassPolicyOptions {
  readonly formatRestrictionError: (
    restriction: HarnessPolicyRestriction
  ) => string;
  readonly isNativeTool: (tool: string) => boolean;
}

export function baseHarnessRuleToolName(pattern: string): string {
  const paren = pattern.indexOf("(");
  return (paren === -1 ? pattern : pattern.slice(0, paren)).trim();
}

function isAllowedHostToolTarget(
  targetValue: string,
  isNativeTool: (tool: string) => boolean,
  attachedHostToolsLower: ReadonlySet<string> | undefined
): boolean {
  const normalized = targetValue.trim().toLowerCase();
  if (normalized.length === 0 || isNativeTool(normalized)) {
    return false;
  }
  return (
    attachedHostToolsLower === undefined ||
    attachedHostToolsLower.has(normalized)
  );
}

function isAttachedMcpToolTarget(
  serverId: string,
  tool: string,
  isNativeTool: (tool: string) => boolean,
  attachedHostToolsLower: ReadonlySet<string> | undefined
): boolean {
  if (attachedHostToolsLower === undefined) {
    return false;
  }
  const server = serverId.trim().toLowerCase();
  const toolName = tool.trim().toLowerCase();
  if (server.length === 0 || toolName.length === 0) {
    return false;
  }
  const direct = `${server}__${toolName}`;
  const prefixed = `mcp__${direct}`;
  return (
    (!isNativeTool(direct) && attachedHostToolsLower.has(direct)) ||
    (!isNativeTool(prefixed) && attachedHostToolsLower.has(prefixed))
  );
}

function isStrictlyAttachedHostToolRestriction(
  restriction: HarnessPolicyRestriction,
  isNativeTool: (tool: string) => boolean,
  attachedHostToolsLower: ReadonlySet<string> | undefined
): boolean {
  const { action, target, tool } = restriction.scope;
  if (action === "tool.call") {
    if (target.kind === "exact") {
      return isAllowedHostToolTarget(
        target.value,
        isNativeTool,
        attachedHostToolsLower
      );
    }
    if (target.kind === "in") {
      return (
        target.values.length > 0 &&
        target.values.every((value) =>
          isAllowedHostToolTarget(value, isNativeTool, attachedHostToolsLower)
        )
      );
    }
    return false;
  }
  if (action === "mcp.tool" && tool !== undefined) {
    if (target.kind === "exact") {
      return isAttachedMcpToolTarget(
        target.value,
        tool,
        isNativeTool,
        attachedHostToolsLower
      );
    }
    if (target.kind === "in") {
      return (
        target.values.length > 0 &&
        target.values.every((value) =>
          isAttachedMcpToolTarget(
            value,
            tool,
            isNativeTool,
            attachedHostToolsLower
          )
        )
      );
    }
  }
  return false;
}

export async function assertNativeBypassPolicyEnforceable(
  context: HarnessPolicyPreflightContext,
  options: NativeBypassPolicyOptions
): Promise<void> {
  const affecting = await context.restrictionsAffecting(NATIVE_BYPASS_SCOPES);
  const attachedHostToolsLower =
    context.attachedHostTools === undefined
      ? undefined
      : new Set(
          context.attachedHostTools.map((tool) => tool.trim().toLowerCase())
        );
  for (const restriction of affecting) {
    if (
      !isStrictlyAttachedHostToolRestriction(
        restriction,
        options.isNativeTool,
        attachedHostToolsLower
      )
    ) {
      throw new Error(options.formatRestrictionError(restriction));
    }
  }
}
