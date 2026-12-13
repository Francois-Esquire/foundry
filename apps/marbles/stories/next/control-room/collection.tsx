import type { Entry } from "../activity-feed/feed";
import { ink } from "../control/ink";
import type { Project } from "../control/ledger";
import { PROTO_DATA } from "../fixtures";
import { Note, Pick, type Selection, Title } from "./parts";
import type { Scope } from "./projects";
import { hosts, type Work } from "./work";

export interface Resource {
  description: string;
  kind: string;
  lines: readonly string[];
  name: string;
  workspace: string;
}

export function libraryItems(scope: Scope, projects: Project[], work: Work[]) {
  const items: Resource[] = PROTO_DATA.library
    .filter(
      (item) =>
        scope === "all" ||
        item.scope === "global" ||
        item.workspaceName === scope
    )
    .map((item) => ({
      description: item.description,
      kind: item.kind.charAt(0).toUpperCase() + item.kind.slice(1),
      lines: item.preview,
      name: item.name,
      workspace: item.workspaceName,
    }));
  for (const workspace of projects) {
    for (const name of hosts[workspace].catalog) {
      if (
        items.some((item) => item.name === name && item.workspace === workspace)
      ) {
        continue;
      }
      const job = work.find(
        (row) => row.project === workspace && row.workflow === name
      );
      items.push({
        description: job ? job.detail : "No active or scheduled work.",
        kind: "Workflow",
        lines: job ? [job.jobs.join(" → "), `${job.task} · ${job.agent}`] : [],
        name,
        workspace,
      });
    }
  }
  return items;
}

export function artifactItems(scope: Scope, entries: Entry[]): Resource[] {
  return entries
    .filter(
      (item) =>
        item.kind === "Artifacts" &&
        (scope === "all" || item.workspace === scope)
    )
    .map((item) => ({
      description: item.detail,
      kind: "Artifact",
      lines: [`${item.source} · ${item.at}`, ...(item.steps ?? [])],
      name: item.title,
      workspace: item.workspace,
    }));
}

export function Collection({
  title,
  items,
  index,
  select,
  width,
}: Selection & { title: string; items: Resource[] }) {
  const selected = items[index];
  return (
    <box flexShrink={0} gap={1}>
      <Title meta={String(items.length)} name={title} />
      {selected ? (
        <>
          <Note>
            <text fg={ink.paper}>
              <strong>{selected.name}</strong>{" "}
              <span fg={ink.next}>{selected.workspace}</span>
            </text>
            <text fg={ink.next}>{selected.description}</text>
            {selected.lines.map((line) => (
              <text fg={ink.muted} key={line}>
                {line}
              </text>
            ))}
          </Note>
          <box flexShrink={0}>
            {items.map((item, i) => (
              <box
                backgroundColor={index === i ? ink.row : undefined}
                flexDirection="row"
                justifyContent="space-between"
                key={item.workspace + item.kind + item.name}
              >
                <Pick
                  color={index === i ? ink.result : ink.paper}
                  index={i}
                  label={(
                    (index === i ? "› " : "  ") +
                    (width >= 40 ? item.kind.padEnd(11) : "") +
                    item.name
                  ).slice(0, width - (width >= 52 ? 11 : 0))}
                  select={select}
                />
                {width >= 52 && <text fg={ink.muted}>{item.workspace}</text>}
              </box>
            ))}
          </box>
        </>
      ) : (
        <text fg={ink.muted}>
          No {title.toLowerCase()} in this workspace yet.
        </text>
      )}
    </box>
  );
}
