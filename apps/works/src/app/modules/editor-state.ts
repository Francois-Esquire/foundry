import { z } from "zod";

const EDITOR_STATE_VERSION = 1;

const readySchema = z.object({
  type: z.literal("foundry.editor-state/ready"),
  version: z.literal(EDITOR_STATE_VERSION),
});

export interface EditorStateConnect {
  readonly binding: string | null;
  readonly nonce: string;
  readonly type: "foundry.editor-state/connect";
  readonly version: typeof EDITOR_STATE_VERSION;
  readonly view: string;
}

const reportSchema = z.object({
  dirty: z.boolean(),
  type: z.literal("foundry.editor-state/report"),
  version: z.literal(EDITOR_STATE_VERSION),
});

export function createEditorStateConnect(input: {
  readonly binding: string | null;
  readonly nonce: string;
  readonly view: string;
}): EditorStateConnect {
  return {
    binding: input.binding,
    nonce: input.nonce,
    type: "foundry.editor-state/connect",
    version: EDITOR_STATE_VERSION,
    view: input.view,
  };
}

export function isEditorStateReady(data: unknown): boolean {
  return readySchema.safeParse(data).success;
}

export function parseEditorStateReport(
  data: unknown
): { readonly dirty: boolean } | null {
  const parsed = reportSchema.safeParse(data);
  return parsed.success ? { dirty: parsed.data.dirty } : null;
}
