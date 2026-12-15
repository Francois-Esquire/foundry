import {
  type HarnessPermissionProfile,
  type HarnessPolicyPreflightContext,
  type RuntimeMode,
  resolveRuntimeMode,
} from "@foundry/core/agents";
import { record } from "../harness/payload";
import type { AppServerConnection } from "./app-server";
import type { CodexDriverOptions } from "./driver";

export const CODEX_SUPPORTED_RUNTIME_MODES: readonly RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

type CodexApprovalPolicy =
  | "untrusted"
  | "on-request"
  | {
      readonly granular: {
        readonly mcp_elicitations: boolean;
        readonly request_permissions: boolean;
        readonly rules: boolean;
        readonly sandbox_approval: boolean;
        readonly skill_approval: boolean;
      };
    };

type CodexSandbox = "read-only" | "workspace-write" | "danger-full-access";

type CodexSandboxPolicy =
  | { readonly type: "readOnly" }
  | {
      readonly excludeSlashTmp: true;
      readonly excludeTmpdirEnvVar: true;
      readonly networkAccess: boolean;
      readonly type: "workspaceWrite";
      readonly writableRoots: readonly string[];
    }
  | { readonly type: "dangerFullAccess" };

export interface CodexRuntimePosture {
  readonly approvalPolicy: CodexApprovalPolicy;
  readonly approvalsReviewer?: "user" | "auto_review";
  readonly sandbox: CodexSandbox;
  readonly sandboxPolicy: CodexSandboxPolicy;
}

const CODEX_COMMAND_TOOLS = ["Bash", "shell"] as const;
export const WRITE_TOOLS = ["Write", "Edit", "fileChange"];
export const CODEX_NATIVE_TOOLS: readonly string[] = [
  ...CODEX_COMMAND_TOOLS,
  ...WRITE_TOOLS,
];

export async function assertCodexPolicyEnforceable(
  context: HarnessPolicyPreflightContext
): Promise<void> {
  const routesApprovalsNatively =
    context.profile.runtimeMode === "full-access" ||
    context.profile.runtimeMode === "auto";
  if (routesApprovalsNatively && context.hasCallerApprovalHook) {
    throw new Error(
      `Codex runtime mode "${context.profile.runtimeMode}" routes built-in approvals natively and cannot enforce a caller approvalHook. Use "approval-required" or omit approvalHook.`
    );
  }
  const hasDisallowedWrite = context.profile.disallowedTools.some((tool) =>
    WRITE_TOOLS.includes(tool)
  );
  if (routesApprovalsNatively && hasDisallowedWrite) {
    throw new Error(
      `Codex runtime mode "${context.profile.runtimeMode}" routes built-in approvals natively and cannot enforce disallowed write tools. Use "approval-required", "auto-accept-edits", or Claude Code.`
    );
  }
  const scopeOf = (tool: string) => ({
    action: "tool.call",
    source: "harness" as const,
    target: { kind: "exact" as const, value: tool.toLowerCase() },
  });
  const [commandRestriction] = await context.restrictionsAffecting(
    CODEX_COMMAND_TOOLS.map(scopeOf)
  );
  if (commandRestriction !== undefined) {
    throw new Error(
      `Codex cannot enforce Authorization ${commandRestriction.kind} restriction (${commandRestriction.reason}) on built-in commands through app-server. Remove this restriction or use Claude Code.`
    );
  }
  if (!routesApprovalsNatively && hasDisallowedWrite) {
    return;
  }
  const promptsFileChangesAsEdit =
    !routesApprovalsNatively &&
    context.profile.runtimeMode === "approval-required";
  const writeRestrictions = await context.restrictionsAffecting(
    WRITE_TOOLS.map(scopeOf)
  );
  const editIds = promptsFileChangesAsEdit
    ? new Set(
        (await context.restrictionsAffecting([scopeOf("Edit")])).map(
          (restriction) => restriction.id
        )
      )
    : undefined;
  const blocked = writeRestrictions.find(
    (restriction) =>
      !(
        editIds !== undefined &&
        restriction.id !== undefined &&
        editIds.has(restriction.id)
      )
  );
  if (blocked !== undefined) {
    throw new Error(
      `Codex cannot enforce Authorization ${blocked.kind} restriction (${blocked.reason}) on built-in write tools under the current posture. Include write tools in disallowedTools or use Claude Code.`
    );
  }
}

const FULL_ACCESS_APPROVAL_POLICY: CodexApprovalPolicy = {
  granular: {
    mcp_elicitations: true,
    request_permissions: false,
    rules: false,
    sandbox_approval: false,
    skill_approval: false,
  },
};

export async function authenticate(
  connection: AppServerConnection,
  options: CodexDriverOptions
): Promise<void> {
  if (options.chatgptAuthTokens) {
    await connection.request("account/login/start", {
      type: "chatgptAuthTokens",
      ...options.chatgptAuthTokens,
    });
    return;
  }
  const apiKey =
    options.apiKey?.trim() ||
    options.env?.OPENAI_API_KEY?.trim() ||
    options.env?.CODEX_API_KEY?.trim() ||
    undefined;
  if (apiKey) {
    await connection.request("account/login/start", { apiKey, type: "apiKey" });
    return;
  }
  if (options.requireSubscription) {
    const response = record(
      await connection.request("account/read", { refreshToken: false })
    );
    if (record(response.account).type !== "chatgpt") {
      throw new Error(
        "The selected Codex home requires a signed-in ChatGPT subscription."
      );
    }
  }
}

export async function refreshSubscription(
  connection: AppServerConnection,
  params: Record<string, unknown>,
  id: string | number,
  options: CodexDriverOptions,
  signal: AbortSignal
): Promise<void> {
  if (!options.refreshChatgptAuthTokens) {
    connection.respondError(
      id,
      "Codex subscription access token expired. Refresh the host login and start a new turn."
    );
    return;
  }
  const tokens = await options.refreshChatgptAuthTokens({
    reason: String(params.reason ?? "expired"),
    ...(typeof params.previousAccountId === "string"
      ? { previousAccountId: params.previousAccountId }
      : {}),
    signal,
  });
  signal.throwIfAborted();
  connection.respond(id, tokens);
}

function assertSupportedDenyRestrictions(
  profile: HarnessPermissionProfile
): void {
  const unsupported = profile.disallowedTools.find(
    (tool) => !WRITE_TOOLS.includes(tool)
  );
  if (unsupported) {
    throw new Error(
      `Codex cannot enforce deny restriction ${unsupported} through app-server. Remove this restriction or use Claude Code; unsupported deny restrictions fail before launch.`
    );
  }
}

function codexSandbox(
  profile: HarnessPermissionProfile,
  requested?: "read-only" | "workspace-write"
): "read-only" | "workspace-write" {
  assertSupportedDenyRestrictions(profile);
  if (
    requested === "read-only" ||
    profile.disallowedTools.some((tool) => WRITE_TOOLS.includes(tool))
  ) {
    return "read-only";
  }
  return profile.allowedTools.some((tool) => WRITE_TOOLS.includes(tool))
    ? "workspace-write"
    : "read-only";
}

function resolveSandboxPair(
  writeDisallowed: boolean,
  writableSandbox: "workspace-write" | "danger-full-access",
  writablePolicy: CodexSandboxPolicy
): Pick<CodexRuntimePosture, "sandbox" | "sandboxPolicy"> {
  return writeDisallowed
    ? { sandbox: "read-only", sandboxPolicy: { type: "readOnly" } }
    : { sandbox: writableSandbox, sandboxPolicy: writablePolicy };
}

export function resolveCodexPosture(
  profile: HarnessPermissionProfile,
  options: {
    readonly cwd: string;
    readonly networkAccess?: boolean;
    readonly sandboxPolicy?: "workspace-write" | "read-only";
  }
): CodexRuntimePosture {
  assertSupportedDenyRestrictions(profile);
  const hasDisallowedWrite = profile.disallowedTools.some((tool) =>
    WRITE_TOOLS.includes(tool)
  );
  const writeDisallowed =
    options.sandboxPolicy === "read-only" || hasDisallowedWrite;
  const workspaceWritePolicy: CodexSandboxPolicy = {
    excludeSlashTmp: true,
    excludeTmpdirEnvVar: true,
    networkAccess: options.networkAccess ?? false,
    type: "workspaceWrite",
    writableRoots: [options.cwd],
  };

  if (profile.runtimeMode === undefined) {
    const sandbox = codexSandbox(profile, options.sandboxPolicy);
    return {
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      ...resolveSandboxPair(
        sandbox === "read-only",
        "workspace-write",
        workspaceWritePolicy
      ),
    };
  }

  const mode = resolveRuntimeMode({
    requested: profile.runtimeMode,
    supported: CODEX_SUPPORTED_RUNTIME_MODES,
  });

  if ((mode === "auto" || mode === "full-access") && hasDisallowedWrite) {
    throw new Error(
      `Codex runtime mode "${mode}" routes built-in approvals natively and cannot enforce disallowed write tools. Use "approval-required", "auto-accept-edits", or Claude Code.`
    );
  }

  switch (mode) {
    case "approval-required":
      return {
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandbox: "read-only",
        sandboxPolicy: { type: "readOnly" },
      };
    case "auto-accept-edits":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        ...resolveSandboxPair(
          writeDisallowed,
          "workspace-write",
          workspaceWritePolicy
        ),
      };
    case "auto":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        ...resolveSandboxPair(
          writeDisallowed,
          "workspace-write",
          workspaceWritePolicy
        ),
      };
    case "full-access":
      return {
        approvalPolicy: FULL_ACCESS_APPROVAL_POLICY,
        ...resolveSandboxPair(writeDisallowed, "danger-full-access", {
          type: "dangerFullAccess",
        }),
      };
    default:
      throw new RangeError(`Unknown Codex runtime mode "${String(mode)}".`);
  }
}
