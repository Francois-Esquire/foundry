import { asBusy } from "~/database/busy";
import { readDatabase } from "~/database/open";
import { DatabaseSessionStore } from "~/database/sessions";
import type { StoreDatabase } from "~/database/types";
import { databasePath } from "~/paths";

export type ToolOutputs = Readonly<Record<string, unknown>>;

export async function readToolOutputsFromDatabase(
  database: StoreDatabase,
  workspace: string,
  sessionId: string,
  toolCallIds: readonly string[]
): Promise<ToolOutputs> {
  const wanted = new Set(toolCallIds);
  const messages = await asBusy(() =>
    new DatabaseSessionStore({ database, scope: workspace }).listMessages(
      sessionId
    )
  );
  return Object.fromEntries(
    messages.flatMap((message) =>
      message.parts.flatMap((part) =>
        part.type === "tool_result" && wanted.has(part.toolCallId)
          ? [[part.toolCallId, part.output] as const]
          : []
      )
    )
  );
}

export async function readToolOutputs(
  marblesDir: string,
  workspace: string,
  sessionId: string,
  toolCallIds: readonly string[]
): Promise<ToolOutputs> {
  const found = await asBusy(() =>
    readDatabase(databasePath(marblesDir), (database) =>
      readToolOutputsFromDatabase(database, workspace, sessionId, toolCallIds)
    )
  );
  return found ?? {};
}
