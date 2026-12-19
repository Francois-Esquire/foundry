import type {
  FormattedResourceKind,
  ResourceItem,
} from "~/cli/format/resources";
import { resourceDetailLines, resourceItemLines } from "~/cli/format/resources";
import type { Layout } from "~/layout";
import { ResourceNotFoundError } from "~/lib/definitions/resources";
import type { RunRecord } from "~/lib/runs/records";
import { runSteps } from "~/lib/runs/trace";
import { connect, type MarblesClient } from "~/process/client";
import { MAX_LIST_LIMIT } from "~/process/contract-schemas";
import { RemoteError } from "~/process/protocol";
import { resolveClientWorkspace } from "~/process/scope";

export interface ResourceCommandContext {
  readonly directory: string;
  readonly json?: boolean;
  readonly layout: Layout;
  readonly print: (line: string) => void;
  readonly source?: string;
  readonly write?: (bytes: Uint8Array) => void;
}

export interface ResourceScopeInput {
  readonly all: boolean;
  readonly workspace?: string;
}

async function resolveLocalHere(
  client: MarblesClient,
  context: ResourceCommandContext
): Promise<string> {
  const id = await resolveClientWorkspace(
    (method, input) => client.command(method, input),
    {
      allowMissing: true,
      cwd: context.directory,
      ignoreSoleFallback: true,
      mode: "read",
      ...(context.source === undefined ? {} : { source: context.source }),
    }
  );
  return id ?? "";
}

async function resolveScope(
  client: MarblesClient,
  input: ResourceScopeInput,
  context: ResourceCommandContext
): Promise<{ readonly here: string; readonly workspace?: string }> {
  if (input.all) {
    return { here: await resolveLocalHere(client, context) };
  }
  try {
    const id = await resolveClientWorkspace(
      (method, inputArgs) => client.command(method, inputArgs),
      {
        cwd: context.directory,
        mode: "read",
        ...(input.workspace === undefined ? {} : { selector: input.workspace }),
        ...(input.workspace === undefined && context.source !== undefined
          ? { source: context.source }
          : {}),
      }
    );
    return { here: id, workspace: id };
  } catch (error) {
    if (
      error instanceof RemoteError &&
      (error.code === "not_found" || error.code === "workspace_required")
    ) {
      throw new ResourceNotFoundError(
        input.workspace === undefined
          ? error.message
          : `no workspace "${input.workspace}"`,
        { cause: error }
      );
    }
    throw error;
  }
}

async function collectPages<T>(
  fetchPage: (cursor: number | undefined) => Promise<{
    readonly items: readonly T[];
    readonly nextCursor?: number;
  }>
): Promise<T[]> {
  const all: T[] = [];
  let cursor: number | undefined;
  for (;;) {
    const page = await fetchPage(cursor);
    all.push(...page.items);
    if (page.nextCursor === undefined) {
      return all;
    }
    cursor = page.nextCursor;
  }
}

function runItemFromRecord(
  record: RunRecord,
  workspaceId: string
): ResourceItem {
  return {
    createdAt: new Date(record.timestamps.createdAt).toISOString(),
    id: record.id,
    owner: workspaceId,
    status: record.status,
    step: record.step,
    steps: runSteps(record),
  };
}

async function fetchResourceItems(
  client: MarblesClient,
  kind: FormattedResourceKind,
  workspace: string | undefined
): Promise<readonly ResourceItem[]> {
  const scope = workspace === undefined ? {} : { workspace };
  switch (kind) {
    case "artifact": {
      const items = await collectPages((cursor) =>
        client.command("artifacts.list", {
          ...(cursor === undefined ? {} : { cursor }),
          limit: MAX_LIST_LIMIT,
          ...scope,
        })
      );
      return items.map(({ artifact, workspaceId }) => ({
        id: artifact.id,
        name: artifact.name,
        owner: workspaceId,
        status: artifact.status,
        type: artifact.type,
        updatedAt: new Date(artifact.updatedAt).toISOString(),
      }));
    }
    case "run": {
      const items = await collectPages((cursor) =>
        client.command("runs.list", {
          includeTrace: true,
          query: {
            ...(cursor === undefined ? {} : { cursor }),
            limit: MAX_LIST_LIMIT,
          },
          ...scope,
        })
      );
      return items.map((item) =>
        item.record === undefined
          ? {
              createdAt: item.queuedAt,
              id: item.id,
              owner: item.workspaceId,
              status: item.status as RunRecord["status"],
              step: item.name,
              steps: [],
            }
          : runItemFromRecord(item.record, item.workspaceId)
      );
    }
    case "sandbox": {
      const items = await collectPages((cursor) =>
        client.command("sandboxes.list", {
          ...(cursor === undefined ? {} : { cursor }),
          limit: MAX_LIST_LIMIT,
          ...scope,
        })
      );
      return items.map(({ sandbox, workspaceId }) => ({
        createdAt: new Date(sandbox.createdAt).toISOString(),
        id: sandbox.id,
        owner: workspaceId,
        status: sandbox.status,
      }));
    }
    case "session": {
      const items = await collectPages((cursor) =>
        client.command("sessions.list", {
          ...(cursor === undefined ? {} : { cursor }),
          limit: MAX_LIST_LIMIT,
          ...scope,
        })
      );
      return items.map(({ messages, session, summarized, workspaceId }) => ({
        id: session.id,
        messages,
        owner: workspaceId,
        summarized,
        updatedAt: new Date(session.updatedAt).toISOString(),
      }));
    }
    default:
      return kind satisfies never;
  }
}

async function fetchResourceDetail(
  client: MarblesClient,
  kind: FormattedResourceKind,
  id: string,
  workspace: string | undefined
): Promise<ResourceItem> {
  const params = { id, ...(workspace === undefined ? {} : { workspace }) };
  try {
    switch (kind) {
      case "artifact": {
        const {
          files,
          item: { artifact, workspaceId },
        } = await client.command("artifacts.get", params);
        return {
          files,
          id: artifact.id,
          name: artifact.name,
          owner: workspaceId,
          status: artifact.status,
          type: artifact.type,
          updatedAt: new Date(artifact.updatedAt).toISOString(),
        };
      }
      case "run": {
        const { item, record } = await client.command("runs.get", params);
        if (record !== undefined) {
          return runItemFromRecord(record, item.workspaceId);
        }
        return {
          createdAt:
            item.queuedAt ?? item.startedAt ?? new Date(0).toISOString(),
          id: item.runId,
          owner: item.workspaceId,
          status: item.status as RunRecord["status"],
          step: item.name,
          steps: [],
        };
      }
      case "sandbox": {
        const {
          item: { sandbox, workspaceId },
        } = await client.command("sandboxes.get", params);
        return {
          createdAt: new Date(sandbox.createdAt).toISOString(),
          id: sandbox.id,
          owner: workspaceId,
          status: sandbox.status,
        };
      }
      case "session": {
        const {
          item: { messages, session, summarized, workspaceId },
        } = await client.command("sessions.get", params);
        return {
          id: session.id,
          messages,
          owner: workspaceId,
          summarized,
          updatedAt: new Date(session.updatedAt).toISOString(),
        };
      }
      default:
        return kind satisfies never;
    }
  } catch (error) {
    if (error instanceof RemoteError && error.code === "not_found") {
      throw new ResourceNotFoundError(`no ${kind} "${id}"`, { cause: error });
    }
    throw error;
  }
}

export async function listResources(
  kind: FormattedResourceKind,
  scopeInput: ResourceScopeInput,
  context: ResourceCommandContext
): Promise<void> {
  const client = await connect({
    layout: context.layout,
    replace: false,
    start: true,
  });
  try {
    const { here, workspace } = await resolveScope(client, scopeInput, context);
    const items = await fetchResourceItems(client, kind, workspace);
    if (context.json) {
      context.print(
        JSON.stringify(
          {
            all: scopeInput.all,
            items,
            kind,
            ...(scopeInput.all ? {} : { workspace: here }),
          },
          null,
          2
        )
      );
      return;
    }
    for (const line of resourceItemLines(kind, items, here)) {
      context.print(line);
    }
  } finally {
    client.close();
  }
}

export async function getResource(
  kind: FormattedResourceKind,
  id: string,
  scopeInput: ResourceScopeInput,
  context: ResourceCommandContext
): Promise<void> {
  const client = await connect({
    layout: context.layout,
    replace: false,
    start: true,
  });
  try {
    const { workspace } = await resolveScope(client, scopeInput, context);
    const found = await fetchResourceDetail(client, kind, id, workspace);
    if (context.json) {
      context.print(JSON.stringify(found, null, 2));
      return;
    }
    for (const line of resourceDetailLines(kind, found)) {
      context.print(line);
    }
  } finally {
    client.close();
  }
}

export async function readArtifactFile(
  id: string,
  path: string,
  scopeInput: ResourceScopeInput,
  context: ResourceCommandContext
): Promise<void> {
  const client = await connect({
    layout: context.layout,
    replace: false,
    start: true,
  });
  try {
    const { workspace } = await resolveScope(client, scopeInput, context);
    const found = await client
      .command("artifacts.get", {
        id,
        ...(workspace === undefined ? {} : { workspace }),
      })
      .catch((error: unknown) => {
        if (error instanceof RemoteError && error.code === "not_found") {
          throw new ResourceNotFoundError(`no artifact "${id}"`, {
            cause: error,
          });
        }
        throw error;
      });
    const paths = found.files.map((file) => file.path);
    if (!paths.includes(path)) {
      throw new ResourceNotFoundError(
        paths.length === 0
          ? `artifact "${id}" has no file "${path}"; it has no files`
          : `artifact "${id}" has no file "${path}"; files: ${paths.join(", ")}`
      );
    }
    const { content, encoding } = await client.command("artifacts.read", {
      id,
      path,
      workspace: found.item.workspaceId,
    });
    if (context.json) {
      context.print(
        JSON.stringify(
          {
            content,
            ...(encoding === "base64" ? { encoding } : {}),
            id,
            path,
          },
          null,
          2
        )
      );
      return;
    }
    const write =
      context.write ??
      ((bytes: Uint8Array) => {
        process.stdout.write(bytes);
      });
    write(
      encoding === "base64"
        ? Buffer.from(content, "base64")
        : new TextEncoder().encode(content)
    );
  } finally {
    client.close();
  }
}
