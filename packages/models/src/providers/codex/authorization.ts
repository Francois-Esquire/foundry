import {
  type HarnessPermissionProfile,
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

export const WRITE_TOOLS = ["Write", "Edit", "fileChange"];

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
  const apiKey = options.apiKey ?? options.env?.OPENAI_API_KEY;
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

export function resolveCodexPosture(
  profile: HarnessPermissionProfile,
  options: {
    readonly cwd: string;
    readonly networkAccess?: boolean;
    readonly sandboxPolicy?: "workspace-write" | "read-only";
  }
): CodexRuntimePosture {
  assertSupportedDenyRestrictions(profile);
  const writeDisallowed =
    options.sandboxPolicy === "read-only" ||
    profile.disallowedTools.some((tool) => WRITE_TOOLS.includes(tool));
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
      sandbox,
      sandboxPolicy:
        sandbox === "read-only" ? { type: "readOnly" } : workspaceWritePolicy,
    };
  }

  const mode = resolveRuntimeMode({
    requested: profile.runtimeMode,
    supported: CODEX_SUPPORTED_RUNTIME_MODES,
  });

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
        sandbox: writeDisallowed ? "read-only" : "workspace-write",
        sandboxPolicy: writeDisallowed
          ? { type: "readOnly" }
          : workspaceWritePolicy,
      };
    case "auto":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandbox: writeDisallowed ? "read-only" : "workspace-write",
        sandboxPolicy: writeDisallowed
          ? { type: "readOnly" }
          : workspaceWritePolicy,
      };
    case "full-access":
      return {
        approvalPolicy: FULL_ACCESS_APPROVAL_POLICY,
        sandbox: writeDisallowed ? "read-only" : "danger-full-access",
        sandboxPolicy: writeDisallowed
          ? { type: "readOnly" }
          : { type: "dangerFullAccess" },
      };
    default:
      throw new RangeError(`Unknown Codex runtime mode "${String(mode)}".`);
  }
}
