import { z } from "zod";

export const EDITOR_STATE_VERSION = 1;

const EDITOR_REPORT_STATUSES = [
  "clean",
  "dirty",
  "saving",
  "conflict",
  "error",
] as const;

export type EditorReportStatus = (typeof EDITOR_REPORT_STATUSES)[number];

const ALLOWED_EDITOR_PROTOCOLS = new Set(["module-app:", "http:", "https:"]);

const readySchema = z.strictObject({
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

const reportSchema = z
  .strictObject({
    binding: z.string().min(1).nullable(),
    dirty: z.boolean().optional(),
    nonce: z.string().min(1),
    status: z.enum(EDITOR_REPORT_STATUSES).optional(),
    type: z.literal("foundry.editor-state/report"),
    version: z.literal(EDITOR_STATE_VERSION),
    view: z.string().min(1),
  })
  .refine((data) => data.dirty !== undefined || data.status !== undefined)
  .refine((data) => !(data.status === "clean" && data.dirty === true))
  .refine((data) => !(data.status === "dirty" && data.dirty === false));

export interface EditorStateReport {
  readonly binding: string | null;
  readonly dirty: boolean;
  readonly nonce: string;
  readonly status: EditorReportStatus;
  readonly type: "foundry.editor-state/report";
  readonly version: typeof EDITOR_STATE_VERSION;
  readonly view: string;
}

export function isValidEditorOrigin(origin: string): boolean {
  if (origin.length === 0) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (!ALLOWED_EDITOR_PROTOCOLS.has(parsed.protocol)) {
    return false;
  }
  if (
    parsed.host.length === 0 ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return false;
  }
  if (parsed.pathname !== "" && parsed.pathname !== "/") {
    return false;
  }
  return `${parsed.protocol}//${parsed.host}` === origin;
}

export function matchesEditorOrigin(
  expectedOrigin: string,
  actualOrigin: string
): boolean {
  return isValidEditorOrigin(expectedOrigin) && expectedOrigin === actualOrigin;
}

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
): EditorStateReport | null {
  const parsed = reportSchema.safeParse(data);
  if (!parsed.success) {
    return null;
  }
  const status: EditorReportStatus =
    parsed.data.status ?? (parsed.data.dirty ? "dirty" : "clean");
  const dirty = parsed.data.dirty ?? status !== "clean";
  return {
    binding: parsed.data.binding,
    dirty,
    nonce: parsed.data.nonce,
    status,
    type: parsed.data.type,
    version: parsed.data.version,
    view: parsed.data.view,
  };
}
