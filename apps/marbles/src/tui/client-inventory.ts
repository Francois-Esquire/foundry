import type { MarblesClient } from "~/process/client";
import type {
  InventoryItem,
  InventoryLoader,
  InventoryPage,
} from "./state/control-room/inventory";

const SEARCH_PAGES = 3;

function formatUtcTimestamp(epochMs: number): string {
  const date = new Date(epochMs);
  return Number.isNaN(date.getTime())
    ? "unknown"
    : `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function messageCountLabel(count: number): string {
  return count === 1 ? "1 message" : `${count} messages`;
}

async function list<T>(
  searchOnly: boolean,
  signal: AbortSignal,
  read: (
    cursor?: number
  ) => Promise<{ items: readonly T[]; nextCursor?: number }>,
  row: (item: T) => InventoryItem
): Promise<InventoryPage> {
  const items: InventoryItem[] = [];
  let cursor: number | undefined;
  let pages = 0;
  do {
    signal.throwIfAborted();
    const page = await read(cursor);
    signal.throwIfAborted();
    pages += 1;
    items.push(...page.items.map(row));
    cursor = page.nextCursor;
  } while (cursor !== undefined && (!searchOnly || pages < SEARCH_PAGES));
  return { items, limited: cursor !== undefined };
}

export function clientInventory(
  client: Pick<MarblesClient, "command">,
  workspace: string
): InventoryLoader {
  const scope = (cursor?: number) => ({
    limit: 100,
    workspace,
    ...(cursor === undefined ? {} : { cursor }),
  });
  return async (kind, signal, options = {}): Promise<InventoryPage> => {
    const searchOnly = options.searchOnly ?? false;
    if (kind === "agents") {
      signal.throwIfAborted();
      const { agents } = await client.command("workspaces.describe", {
        id: workspace,
      });
      return {
        items: agents.map((agent) => ({
          description:
            [agent.provider, agent.model].filter(Boolean).join(" / ") ||
            "Default route",
          id: agent.id,
          kind: "Agent",
          ...(agent.model ? { model: agent.model } : {}),
          ...(agent.provider ? { provider: agent.provider } : {}),
          status: "registered",
          title: agent.id,
          workspace,
        })),
        limited: false,
      };
    }
    if (kind === "artifacts") {
      return await list(
        searchOnly,
        signal,
        (cursor) => client.command("artifacts.list", scope(cursor)),
        ({ artifact, workspaceId }) => ({
          artifactType: artifact.type,
          description: `${artifact.type} · updated ${formatUtcTimestamp(artifact.updatedAt)}`,
          id: artifact.id,
          kind: "Artifact",
          status: artifact.status,
          title: artifact.name,
          updatedAt: artifact.updatedAt,
          workspace: workspaceId,
        })
      );
    }
    const [sandboxes, sessions] = await Promise.all([
      list(
        searchOnly,
        signal,
        (cursor) => client.command("sandboxes.list", scope(cursor)),
        ({ sandbox, workspaceId }) => ({
          createdAt: sandbox.createdAt,
          description: `Created ${formatUtcTimestamp(sandbox.createdAt)}`,
          id: sandbox.id,
          kind: "Sandbox",
          status: sandbox.status,
          title: sandbox.id,
          workspace: workspaceId,
        })
      ),
      list(
        searchOnly,
        signal,
        (cursor) => client.command("sessions.list", scope(cursor)),
        ({ session, workspaceId, messages, summarized }) => ({
          description: [
            messageCountLabel(messages),
            ...(summarized ? ["summarized"] : []),
            `updated ${formatUtcTimestamp(session.updatedAt)}`,
          ].join(" · "),
          id: session.id,
          kind: "Session",
          messageCount: messages,
          sessionStatus: session.status,
          status: session.status,
          summarized,
          title: session.title || session.id,
          updatedAt: session.updatedAt,
          workspace: workspaceId,
        })
      ),
    ]);
    return {
      items: [...sandboxes.items, ...sessions.items],
      limited: sandboxes.limited || sessions.limited,
    };
  };
}
