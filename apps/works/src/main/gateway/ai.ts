import { z } from "zod";
import { AI_LIMITS, parseAiPolicy } from "~/main/ai/budget";
import type { ModuleAi } from "~/main/ai/service";
import {
  constrained,
  defineStream,
  defineUnary,
  fields,
  object,
  optional,
  portable,
  required,
  text,
  type WorksCapability,
} from "~/main/gateway/provider-kit";

export const AI_CAPABILITIES = Object.freeze({
  generate: "works.ai.generate",
  stream: "works.ai.stream",
});

const aiUsagePortable = object(
  {
    inputTokens: portable({
      description: "Prompt tokens consumed.",
      type: "integer",
    }),
    outputTokens: portable({
      description: "Completion tokens generated.",
      type: "integer",
    }),
    totalTokens: portable({
      description: "Total tokens billed to this session budget.",
      type: "integer",
    }),
  },
  ["inputTokens", "outputTokens", "totalTokens"]
);

const aiInput = fields({
  maxOutputTokens: optional(
    z.number().int().positive().max(AI_LIMITS.maxTokensPerRequestCap),
    portable({
      description: "Optional output token limit (clamped to approved policy).",
      type: "integer",
    })
  ),
  model: optional(
    z.string().trim().min(1).max(160),
    text("Optional model id (must be allowed by this Module's grant).")
  ),
  prompt: required(
    z.string().trim().min(1).max(AI_LIMITS.maxPromptChars),
    text("User prompt sent to the host-governed model.")
  ),
  system: optional(
    z.string().max(AI_LIMITS.maxSystemChars),
    text("Optional system instructions.")
  ),
});

function aiGenerateCapability(ai: ModuleAi): WorksCapability {
  const capability = AI_CAPABILITIES.generate;
  return defineUnary({
    capability,
    documentation:
      "Run a single-turn text generation using host Vault credentials, governed by model allowlist and session token budgets.",
    input: aiInput,
    invoke: (input, context, policy) =>
      ai.generate(context.principal, input, policy.value, context.signal),
    output: object(
      {
        finishReason: text("Final turn status."),
        model: text("Resolved host model id."),
        provider: text("Resolved host provider id."),
        text: text("Generated assistant text."),
        usage: aiUsagePortable,
      },
      ["finishReason", "model", "provider", "text", "usage"]
    ),
    policy: constrained(capability, parseAiPolicy),
  });
}

function aiStreamCapability(ai: ModuleAi): WorksCapability {
  const capability = AI_CAPABILITIES.stream;
  return defineStream({
    capability,
    documentation:
      "Stream a single-turn text generation using host Vault credentials, governed by model allowlist and session token budgets.",
    event: object(
      {
        finishReason: text("Final turn status (on finish event)."),
        model: text("Resolved host model id (on finish event)."),
        provider: text("Resolved host provider id (on finish event)."),
        text: text("Streamed text delta or final assembled text."),
        type: portable({
          description: "Event kind: delta or finish.",
          enum: ["delta", "finish"],
          type: "string",
        }),
        usage: aiUsagePortable,
      },
      ["text", "type"]
    ),
    input: aiInput,
    invoke: (input, context, policy) =>
      ai.stream(context.principal, input, policy.value, context.signal),
    policy: constrained(capability, parseAiPolicy),
  });
}

export function aiCapabilities(ai: ModuleAi): readonly WorksCapability[] {
  return [aiGenerateCapability(ai), aiStreamCapability(ai)];
}
