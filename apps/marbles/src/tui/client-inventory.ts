import type { MarblesClient } from "~/process/client";
import type { InventoryLoader, Resource } from "./state/control-room/inventory";

async function list<T>(
  signal: AbortSignal,
  read: (
    cursor?: number
  ) => Promise<{ items: readonly T[]; nextCursor?: number }>,
  row: (item: T) => Resource
) {
  const items: Resource[] = [];
  let cursor: number | undefined;
  do {
    signal.throwIfAborted();
    const page = await read(cursor);
    items.push(...page.items.map(row));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return items;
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
  return async (kind, signal) => {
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
      return await list(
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
    }
    const [sandboxes, sessions] = await Promise.all([
      list(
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
    return [...sandboxes, ...sessions];
  };
}
