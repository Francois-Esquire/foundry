import { z } from "zod";
import {
  MODULE_BUS_LIMITS,
  type ModuleBus,
  type ModuleBusPolicy,
} from "~/main/ecosystem/module-bus";
import {
  constrained,
  defineUnary,
  described,
  fields,
  object,
  optional,
  required,
  text,
  type WorksCapability,
} from "~/main/gateway/provider-kit";

export const MODULE_BUS_CAPABILITIES = Object.freeze({
  call: "works.modules.call",
});

const TARGET_PATTERN = /^[A-Za-z0-9._-]+:[A-Za-z0-9._-]+$/;

const moduleBusConstraintsSchema = z.strictObject({
  targets: z
    .array(
      z
        .string()
        .trim()
        .regex(
          TARGET_PATTERN,
          'Target must use "<moduleId>:<operation>" format'
        )
    )
    .min(1)
    .max(MODULE_BUS_LIMITS.maxTargets),
});

function parseModuleBusPolicy(raw: unknown): ModuleBusPolicy {
  const parsed = moduleBusConstraintsSchema.parse(raw);
  return { targets: [...new Set(parsed.targets)].sort() };
}

export function moduleBusCapabilities(
  bus: ModuleBus
): readonly WorksCapability[] {
  const capability = MODULE_BUS_CAPABILITIES.call;
  return [
    defineUnary({
      capability,
      documentation:
        "Invoke an explicitly exported operation on another installed Works Module, gated by target allowlists and cycle/depth limits.",
      input: fields({
        input: optional(
          z.unknown(),
          described("JSON input forwarded to the target Module operation.")
        ),
        operation: required(
          z.string().trim().min(1).max(120),
          text("Exported operation name on the target Module.")
        ),
        targetModuleId: required(
          z.string().trim().min(1).max(120),
          text("Target Module id.")
        ),
      }),
      invoke: (input, context, policy) =>
        bus.call(
          context.principal,
          {
            input: input.input ?? {},
            operation: input.operation,
            targetModuleId: input.targetModuleId,
          },
          policy.value,
          context.signal
        ),
      output: object(
        {
          output: described("Operation return value."),
          target: text("Invoked '<moduleId>:<operation>' target."),
        },
        ["output", "target"]
      ),
      policy: constrained(capability, parseModuleBusPolicy),
    }),
  ];
}
