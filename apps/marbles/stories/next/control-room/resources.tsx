import { ink } from "../control/ink";
import { type Project, projects, routes } from "../control/ledger";
import { colors, Note, Pick, Rule, type Selection, Title } from "./parts";

import { hosts, type Work } from "./work";

const allAgents = Object.keys(routes) as (keyof typeof routes)[];
export function availableAgents(workspaces: Project[]) {
  return allAgents.filter((agent) =>
    workspaces.some((key) => hosts[key].agents.some((value) => value === agent))
  );
}
export function Resources({
  workspaces: order,
  work,
  index,
  select,
  width,
  byAgent,
}: { workspaces: Project[]; work: Work[]; byAgent: boolean } & Selection) {
  const agents = availableAgents(order);
  const name = order[index] ?? "foundry";
  const agent = agents[index] ?? "Builder";
  const matching = order.filter((key) =>
    hosts[key].agents.some((value) => value === agent)
  );
  const displayed = byAgent ? matching : [name];
  return (
    <box flexShrink={0} gap={1}>
      <Title
        meta={`${order.length} workspace${order.length === 1 ? "" : "s"} · ${agents.length} agents`}
        name={byAgent ? "Agents" : "Infrastructure"}
      />
      <box columnGap={1} flexDirection="row" flexShrink={0} flexWrap="wrap">
        {(byAgent ? agents : order).map((label, i) => (
          <Pick
            active={i === index}
            color={byAgent ? ink.live : colors[order[i] ?? "foundry"]}
            index={i}
            key={label}
            label={` ${label} `}
            select={select}
          />
        ))}
      </box>
      {byAgent ? (
        <Note>
          <text fg={ink.live}>
            {agent} / {routes[agent].join(" · ")}
          </text>
          <text fg={ink.next}>Available in {matching.join(", ")}</text>
        </Note>
      ) : (
        <box flexShrink={0}>
          {order.map((key) => (
            <text fg={ink.next} key={key}>
              <span fg={colors[key]}>{`■ ${key.padEnd(11)}`}</span>
              {projects[key].host.padEnd(14)}
              {hosts[key].sandboxes.map(() => "▣ ").join("")}{" "}
              {hosts[key].catalog.length} workflows
            </text>
          ))}
        </box>
      )}
      <Rule width={width} />
      {displayed.map((key) => {
        const host = hosts[key];
        const jobs = work.filter(
          (row) => row.project === key && (!byAgent || row.agent === agent)
        );
        return (
          <box flexShrink={0} key={key}>
            <text fg={colors[key]}>
              <strong>◈ {key}</strong> {host.pool}
            </text>
            <text fg={ink.next}>├─ Sandboxes {host.sandboxes.join(" · ")}</text>
            <text fg={ink.next}>├─ Agents {host.agents.join(" · ")}</text>
            <text fg={ink.next}>├─ Catalog {host.catalog.join(" · ")}</text>
            <text fg={ink.paper}>
              ╰─ Work{" "}
              {jobs.length ? jobs.map((job) => job.task).join(" · ") : "Idle"}
            </text>
          </box>
        );
      })}
    </box>
  );
}
