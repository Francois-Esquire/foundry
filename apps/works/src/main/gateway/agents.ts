import type { ModuleCommands } from "@foundry/modules";
import {
  EXECUTION_STATUSES,
  type ExecutionStatus,
} from "@foundry.sh/marbles/lib";
import { z } from "zod";
import type { CancelRequestResult, ModuleAgents } from "~/main/ai/agents";
import { AI_LIMITS, parseAgentPolicy } from "~/main/ai/budget";
import { authorizeRuntimePermit } from "~/main/gateway/authority";
import {
  constrained,
  defineStream,
  defineUnary,
  fields,
  input,
  noConstraints,
  object,
  optional,
  portable,
  required,
  text,
  type WorksCapability,
} from "~/main/gateway/provider-kit";

export const AGENT_CAPABILITIES = Object.freeze({
  cancel: "works.agents.cancel",
  run: "works.agents.run",
  stream: "works.agents.stream",
});

export interface AgentsHost {
  readonly agents: Pick<
    ModuleAgents,
    "cancel" | "cancelInstallation" | "cancelRequest" | "run" | "stream"
  >;
  readonly modules: Pick<ModuleCommands, "authorization" | "getGatewayContext">;
}

const statusPortable = portable({
  description: "Current durable agent execution status.",
  enum: [...EXECUTION_STATUSES],
  type: "string",
});

const usagePortable = object(
  {
    inputTokens: portable({ description: "Input tokens.", type: "integer" }),
    outputTokens: portable({ description: "Output tokens.", type: "integer" }),
    totalTokens: portable({ description: "Total tokens.", type: "integer" }),
  },
  ["inputTokens", "outputTokens", "totalTokens"]
);

const executionInput = fields({
  execution: required(
    z.string().min(1).max(200),
    text("The execution id returned by works.agents.run.")
  ),
});

type AgentCancelInput =
  | { readonly execution: string }
  | { readonly request: string };

type AgentCancelOutput =
  | { readonly status: ExecutionStatus }
  | CancelRequestResult;

const cancelInput = input<AgentCancelInput>(
  z.union([
    z.strictObject({ execution: z.string().min(1).max(200) }),
    z.strictObject({ request: z.string().min(1).max(200) }),
  ]),
  object(
    {
      execution: text("The execution id returned by works.agents.run."),
      request: text("The idempotency request id passed to works.agents.run."),
    },
    [],
    "Provide either `execution` or `request` (not both)."
  )
);

const ownOnly = (capability: string) =>
  noConstraints(
    capability,
    "own",
    `${capability} acts on this app's own agent runs; it takes no constraints`
  );

function agentRunCapability(host: AgentsHost): WorksCapability {
  const capability = AGENT_CAPABILITIES.run;
  return defineUnary({
    capability,
    documentation:
      "Start a durable, governed multi-step agent execution with host Vault credentials, model allowlists, token ceilings, and attenuated capability delegation.",
    input: fields({
      delegateCapabilities: optional(
        z
          .array(z.string().trim().min(1).max(160))
          .max(AI_LIMITS.maxAllowedCapabilities),
        portable({
          description:
            "Optional subset of this Module's approved capabilities to delegate (attenuated) to this agent run.",
          items: text("Capability name."),
          type: "array",
        })
      ),
      maxSteps: optional(
        z.number().int().min(1).max(AI_LIMITS.maxStepsCap),
        portable({
          description: "Optional step ceiling (clamped to approved policy).",
          type: "integer",
        })
      ),
      model: optional(
        z.string().trim().min(1).max(160),
        text("Optional model id (must be allowed by this Module's grant).")
      ),
      prompt: required(
        z.string().trim().min(1).max(AI_LIMITS.maxPromptChars),
        text("Task prompt for the governed agent run.")
      ),
      request: required(
        z.string().min(1).max(200),
        text(
          "Idempotency key for this agent run: resending returns the same execution; reusing for different input is refused."
        )
      ),
      system: optional(
        z.string().max(AI_LIMITS.maxSystemChars),
        text("Optional system instructions for the agent.")
      ),
    }),
    invoke: (request, context, policy) =>
      host.agents.run(context.principal, request, policy.value, async () => {
        const { permit } = await authorizeRuntimePermit(
          host.modules,
          context.principal,
          { capability, digest: policy.digest },
          context.invocationId
        );
        return permit;
      }),
    output: object(
      {
        execution: text("Durable execution id to pass to stream or cancel."),
        retried: portable({
          description:
            "True when this request matched an earlier idempotent start.",
          type: "boolean",
        }),
        status: statusPortable,
      },
      ["execution", "retried", "status"]
    ),
    policy: constrained(capability, parseAgentPolicy),
    revoked: ({ installationId }) =>
      host.agents.cancelInstallation(installationId),
  });
}

function agentStreamCapability(host: AgentsHost): WorksCapability {
  const capability = AGENT_CAPABILITIES.stream;
  return defineStream({
    capability,
    documentation:
      "Stream live status, text deltas, and step events for an agent execution started by this Module.",
    event: object(
      {
        delta: text("Streamed text chunk (on delta event)."),
        error: portable({
          description: "Error summary when failed, cancelled, or interrupted.",
        }),
        execution: text("Durable execution id."),
        kind: portable({
          description: "Event kind.",
          enum: ["snapshot", "delta", "step", "status"],
          type: "string",
        }),
        model: text("Resolved model id."),
        provider: text("Resolved provider id."),
        status: statusPortable,
        step: portable({
          description: "1-based step counter (on step event).",
          type: "integer",
        }),
        steps: portable({
          description: "Total steps completed so far.",
          type: "integer",
        }),
        text: text("Accumulated assistant text."),
        toolName: text("Tool invoked on this step, if any."),
        usage: usagePortable,
      },
      ["execution", "kind"]
    ),
    input: executionInput,
    invoke: ({ execution }, context) =>
      host.agents.stream(context.principal, execution, context.signal),
    policy: ownOnly(capability),
  });
}

function agentCancelCapability(host: AgentsHost): WorksCapability {
  const capability = AGENT_CAPABILITIES.cancel;
  return defineUnary({
    capability,
    documentation:
      "Cancel a running or pending agent execution started by this Module by execution id or request id, and revoke its delegated grants.",
    input: cancelInput,
    invoke: (target, context): Promise<AgentCancelOutput> =>
      "execution" in target
        ? host.agents.cancel(context.principal, target.execution)
        : host.agents.cancelRequest(context.principal, target.request),
    output: object(
      {
        execution: text(
          "Execution id when cancelling a request that had already launched."
        ),
        kind: portable({
          description:
            "Request cancellation outcome: cancelled-execution, cancelled-request, or already-settled.",
          enum: ["already-settled", "cancelled-execution", "cancelled-request"],
          type: "string",
        }),
        request: text("Cancelled request id when cancelled before launch."),
        status: statusPortable,
      },
      ["status"]
    ),
    policy: ownOnly(capability),
  });
}

export function agentCapabilities(
  host: AgentsHost
): readonly WorksCapability[] {
  return [
    agentRunCapability(host),
    agentStreamCapability(host),
    agentCancelCapability(host),
  ];
}
