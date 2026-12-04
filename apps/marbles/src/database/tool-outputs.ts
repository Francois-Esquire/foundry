import { asBusy } from "~/database/busy";
import { readDatabase } from "~/database/open";
import { DatabaseSessionStore } from "~/database/sessions";
import { stateDatabase } from "~/layout";

export type ToolOutputs = Readonly<Record<string, unknown>>;

export async function readToolOutputs(
  state: string,
  workspace: string,
  sessionId: string,
  toolCallIds: readonly string[]
): Promise<ToolOutputs> {
  const wanted = new Set(toolCallIds);
  const found = await asBusy(() =>
    readDatabase(stateDatabase(state), async (database) => {
      const messages = await new DatabaseSessionStore({
        database,
        scope: workspace,
      }).listMessages(sessionId);
      return Object.fromEntries(
        messages.flatMap((message) =>
          message.parts.flatMap((part) =>
            part.type === "tool_result" && wanted.has(part.toolCallId)
              ? [[part.toolCallId, part.output] as const]
              : []
          )
        )
      );
    })
  );
  return found ?? {};
}
