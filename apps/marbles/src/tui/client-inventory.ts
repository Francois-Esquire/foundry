import type { MarblesClient } from "~/process/client";
import type { InventoryLoader, Resource } from "./state/control-room/inventory";

const SEARCH_PAGES = 3;
async function list<T>(
  searchOnly: boolean,
  signal: AbortSignal,
  read: (
    cursor?: number
  ) => Promise<{ items: readonly T[]; nextCursor?: number }>,
  row: (item: T) => Resource
) {
  const items: Resource[] = [];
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
  return async (kind, signal, searchOnly = false) => {
    if (kind === "agents") {
      signal.throwIfAborted();
      const { agents } = await client.command("workspaces.describe", {
        id: workspace,
      });
      return agents.map((agent) => ({
        description:
          [agent.provider, agent.model].filter(Boolean).join(" / ") ||
          "Default route",
        id: agent.id,
        kind: "Agent",
        status: "registered",
        title: agent.id,
        workspace,
      }));
    }
    if (kind === "artifacts") {
      const page = await list(
        searchOnly,
        signal,
        (cursor) => client.command("artifacts.list", scope(cursor)),
        ({ artifact, workspaceId }) => ({
          description: `${artifact.type} · updated ${new Date(artifact.updatedAt).toLocaleString()}`,
          id: artifact.id,
          kind: "Artifact",
          status: artifact.status,
          title: artifact.name,
          workspace: workspaceId,
        })
      );
      return page.limited
        ? { items: page.items, limited: true as const }
        : page.items;
    }
    const [sandboxes, sessions] = await Promise.all([
      list(
        searchOnly,
        signal,
        (cursor) => client.command("sandboxes.list", scope(cursor)),
        ({ sandbox, workspaceId }) => ({
          description: `Created ${new Date(sandbox.createdAt).toLocaleString()}`,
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
          description: `${summarized} summarized · updated ${new Date(session.updatedAt).toLocaleString()}`,
          id: session.id,
          kind: "Session",
          status: `${messages} messages`,
          title: session.id,
          workspace: workspaceId,
        })
      ),
    ]);
    const items = [...sandboxes.items, ...sessions.items];
    return sandboxes.limited || sessions.limited
      ? { items, limited: true as const }
      : items;
  };
}
