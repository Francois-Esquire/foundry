import type { Artifact } from "@foundry/artifacts";
import type { ContainerRow } from "@foundry/sandbox";
import type {
  ArtifactFile,
  ResourceView,
  StoredResource,
} from "~/database/resources";
import type { ResourceKind } from "~/lib/definitions/resources";
import type { RunRecord } from "~/lib/runs/records";
import type { RunStep } from "~/lib/runs/trace";
import { runSteps } from "~/lib/runs/trace";

export type FormattedResourceKind = Extract<
  ResourceKind,
  "artifact" | "run" | "sandbox" | "session"
>;

interface ResourceOwnership {
  readonly id: string;
  readonly owner: string;
}

interface ArtifactResourceItem extends ResourceOwnership {
  readonly files?: readonly ArtifactFile[];
  readonly name: string;
  readonly status: Artifact["status"];
  readonly type: Artifact["type"];
  readonly updatedAt: string;
}

interface RunResourceItem extends ResourceOwnership {
  readonly createdAt: string;
  readonly status: RunRecord["status"];
  readonly step: RunRecord["step"];
  readonly steps: readonly RunStep[];
}

interface SandboxResourceItem extends ResourceOwnership {
  readonly createdAt: string;
  readonly status: ContainerRow["status"];
}

interface SessionResourceItem extends ResourceOwnership {
  readonly messages: number;
  readonly summarized: boolean;
  readonly updatedAt: string;
}

export type ResourceItem =
  | ArtifactResourceItem
  | RunResourceItem
  | SandboxResourceItem
  | SessionResourceItem;

export async function resourceLines(
  kind: FormattedResourceKind,
  view: ResourceView,
  here: string
): Promise<string[]> {
  return resourceItemLines(kind, await resourceItems(kind, view), here);
}

export function resourceItemLines(
  kind: FormattedResourceKind,
  items: readonly ResourceItem[],
  here: string
): string[] {
  switch (kind) {
    case "artifact":
      return (items as readonly ArtifactResourceItem[]).map(
        (item) =>
          `${item.id}  ${item.name}  ${item.type}  [${item.status}]  ${item.updatedAt}${belongingItem(item, here)}`
      );
    case "run":
      return (items as readonly RunResourceItem[]).flatMap((item) => [
        `${item.id}  ${item.step}  [${item.status}]  ${item.createdAt}${belongingItem(item, here)}`,
        ...stepLines(item.steps, "  "),
      ]);
    case "sandbox":
      return (items as readonly SandboxResourceItem[]).map(
        (item) =>
          `${item.id}  [${item.status}]  ${item.createdAt}${belongingItem(item, here)}`
      );
    case "session":
      return (items as readonly SessionResourceItem[]).map(
        (item) =>
          `${item.id}  ${String(item.messages)} messages  ${item.updatedAt}  summary: ${item.summarized ? "yes" : "no"}${belongingItem(item, here)}`
      );
    default:
      return kind satisfies never;
  }
}

export function resourceDetailLines(
  kind: FormattedResourceKind,
  item: ResourceItem
): string[] {
  const base = [`id: ${item.id}`, `workspace: ${item.owner}`];
  switch (kind) {
    case "artifact": {
      const artifact = item as ArtifactResourceItem;
      return [
        ...base,
        `name: ${artifact.name}`,
        `type: ${artifact.type}`,
        `status: ${artifact.status}`,
        `updated: ${artifact.updatedAt}`,
      ];
    }
    case "run": {
      const run = item as RunResourceItem;
      return [
        ...base,
        `step: ${run.step}`,
        `status: ${run.status}`,
        `created: ${run.createdAt}`,
        ...(run.steps.length === 0
          ? []
          : ["steps:", ...stepLines(run.steps, "  ")]),
      ];
    }
    case "sandbox": {
      const sandbox = item as SandboxResourceItem;
      return [
        ...base,
        `status: ${sandbox.status}`,
        `created: ${sandbox.createdAt}`,
      ];
    }
    case "session": {
      const session = item as SessionResourceItem;
      return [
        ...base,
        `messages: ${String(session.messages)}`,
        `summary: ${session.summarized ? "yes" : "no"}`,
        `updated: ${session.updatedAt}`,
      ];
    }
    default:
      return kind satisfies never;
  }
}

export async function resourceItems(
  kind: FormattedResourceKind,
  view: ResourceView,
  id?: string
): Promise<readonly ResourceItem[]> {
  const rows = async <K extends FormattedResourceKind>(
    resourceKind: K,
    list: () => Promise<readonly StoredResource<K>[]>
  ): Promise<readonly StoredResource<K>[]> => {
    if (id === undefined) {
      return list();
    }
    const found = await view.get(resourceKind, id);
    return found ? [found] : [];
  };
  switch (kind) {
    case "artifact":
      return (await rows("artifact", () => view.artifacts())).map((shown) => ({
        id: shown.ref.id,
        name: shown.value.name,
        owner: shown.workspaceId,
        status: shown.value.status,
        type: shown.value.type,
        updatedAt: new Date(shown.value.updatedAt).toISOString(),
      }));
    case "run":
      return (await rows("run", () => view.runs())).map((shown) => {
        const { record } = shown.value;
        return {
          createdAt: new Date(record.timestamps.createdAt).toISOString(),
          id: record.id,
          owner: shown.workspaceId,
          status: record.status,
          step: record.step,
          steps: runSteps(record),
        };
      });
    case "sandbox":
      return (await rows("sandbox", () => view.sandboxes())).map((shown) => ({
        createdAt: new Date(shown.value.createdAt).toISOString(),
        id: shown.ref.id,
        owner: shown.workspaceId,
        status: shown.value.status,
      }));
    case "session": {
      const sessions = await rows("session", () => view.sessions());
      const tallies = await view.messageTallies(
        sessions.map(({ ref }) => ref.id)
      );
      return sessions.map((shown) => {
        const tally = tallies.get(shown.ref.id);
        return {
          id: shown.ref.id,
          messages: tally?.messages ?? 0,
          owner: shown.workspaceId,
          summarized: Boolean(tally?.summarized),
          updatedAt: new Date(shown.value.updatedAt).toISOString(),
        };
      });
    }
    default:
      return kind satisfies never;
  }
}

export async function resourceDetail(
  kind: FormattedResourceKind,
  view: ResourceView,
  id: string
): Promise<ResourceItem | undefined> {
  const [found] = await resourceItems(kind, view, id);
  if (found === undefined || kind !== "artifact") {
    return found;
  }
  return {
    ...(found as ArtifactResourceItem),
    files: await view.artifactFiles(id, found.owner),
  };
}

function stepLines(steps: readonly RunStep[], indent: string): string[] {
  return steps.flatMap((step) => [
    `${indent}${step.name}  [${step.status}]`,
    ...stepLines(step.children, `${indent}  `),
  ]);
}

function belongingItem(
  item: Pick<ResourceItem, "owner">,
  here: string
): string {
  return item.owner === here ? "" : `  from ${item.owner}`;
}
