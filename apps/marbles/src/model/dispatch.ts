import type { JsonValue } from "@foundry/lib/json";
import { z } from "zod";

import type { DispatchOptions } from "~/model/connection";

export const dispatchSchema = z.object({
  agent: z.string().trim().min(1).optional(),
  compaction: z.boolean().optional(),
  cwd: z.string().min(1).optional(),
  instructions: z.string().trim().min(1).optional(),
  maxTurns: z
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .optional()
    .describe(
      "Maximum model/tool steps, not a target. Supported by network models and local Claude Code, not local Codex/Pi."
    ),
  model: z.string().min(1).optional(),
  prompt: z.string().trim().min(1),
  provider: z.string().min(1).optional(),
  readOnly: z
    .literal(true)
    .optional()
    .describe(
      "Run the agent read-only: it may read and search but never edit, run commands, or reach the web, whatever the workspace allows."
    ),
  session: z
    .object({
      id: z.string().min(1),
      implementation: z.string().optional(),
      input: (z.json() as z.ZodType<JsonValue, JsonValue>).optional(),
      instance: z.string().optional(),
      model: z.string().optional(),
      noInput: z.literal(true).optional(),
      provider: z.string().optional(),
    })
    .refine((ref) => ref.input === undefined || ref.noInput !== true, {
      message: "a session keeps either an input or noInput, not both",
    })
    .optional()
    .describe(
      "Continue this session: pass back the session a dispatch returned, unchanged."
    ),
  timeoutMs: z.int().positive().max(2_147_483_647).optional(),
}) satisfies z.ZodType<DispatchOptions>;
