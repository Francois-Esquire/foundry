import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type {
  FormattedResourceKind,
  ResourceItem,
} from "~/cli/format/resources";
import {
  resourceDetail,
  resourceDetailLines,
  resourceItemLines,
  resourceItems,
} from "~/cli/format/resources";
import { readResourceView } from "~/database/open";
import { ALL_WORKSPACES, type ViewScope } from "~/database/resources";
import { ResourceNotFoundError } from "~/lib/definitions/resources";
import type { Workspace } from "~/state/workspace";
import { insideState, workspaceState } from "~/state/workspace";

export interface ResourceCommandContext {
  readonly directory: string;
  readonly json?: boolean;
  readonly print: (line: string) => void;
  readonly state: string;
  readonly workspace: Workspace;
}

export interface ResourceScopeInput {
  readonly all: boolean;
  readonly workspace?: string;
}

async function resolveScope(
  input: ResourceScopeInput,
  context: ResourceCommandContext
): Promise<{ readonly here: string; readonly scope: ViewScope }> {
  if (input.all) {
    return { here: context.workspace.id, scope: ALL_WORKSPACES };
  }
  if (input.workspace === undefined) {
    return {
      here: context.workspace.id,
      scope: { workspace: context.workspace.id },
    };
  }
  const target = await resolveWorkspaceTarget(
    context.state,
    context.directory,
    input.workspace
  );
  return { here: target.id, scope: { workspace: target.id } };
}

export async function resolveWorkspaceTarget(
  state: string,
  directory: string,
  target: string
): Promise<{ readonly id: string; readonly root: string }> {
  const resolvedPath = resolve(directory, target);
  const matched = await readResourceView(state, async (view) => {
    const byId = await view.get("workspace", target);
    if (byId !== undefined && insideState(state, byId.ref.id)) {
      return byId.value;
    }
    return (await view.all("workspace"))
      .map(({ value }) => value)
      .find(
        (entry) =>
          insideState(state, entry.id) && resolve(entry.root) === resolvedPath
      );
  });
  if (matched !== undefined) {
    return { id: matched.id, root: matched.root };
  }
  if (existsSync(resolvedPath)) {
    const derived = workspaceState(state, resolvedPath);
    return { id: derived.id, root: derived.root };
  }
  throw new ResourceNotFoundError(`no workspace "${target}"`);
}

export async function listResources(
  kind: FormattedResourceKind,
  scopeInput: ResourceScopeInput,
  context: ResourceCommandContext
): Promise<void> {
  const { here, scope } = await resolveScope(scopeInput, context);
  const items: readonly ResourceItem[] =
    (await readResourceView(
      context.state,
      (view) => resourceItems(kind, view),
      scope
    )) ?? [];
  if (context.json) {
    context.print(
      JSON.stringify(
        {
          all: scopeInput.all,
          items,
          kind,
          ...(scope === ALL_WORKSPACES ? {} : { workspace: here }),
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
}

export async function getResource(
  kind: FormattedResourceKind,
  id: string,
  scopeInput: ResourceScopeInput,
  context: ResourceCommandContext
): Promise<void> {
  const scope =
    scopeInput.workspace === undefined
      ? ALL_WORKSPACES
      : (await resolveScope(scopeInput, context)).scope;
  const found = await readResourceView(
    context.state,
    (view) => resourceDetail(kind, view, id),
    scope
  );
  if (
    found === undefined ||
    (scope !== ALL_WORKSPACES && found.owner !== scope.workspace)
  ) {
    throw new ResourceNotFoundError(`no ${kind} "${id}"`);
  }
  if (context.json) {
    context.print(JSON.stringify(found, null, 2));
    return;
  }
  for (const line of resourceDetailLines(kind, found)) {
    context.print(line);
  }
}
