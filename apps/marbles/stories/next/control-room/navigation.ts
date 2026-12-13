import { type Filter, filters } from "../activity-feed/feed";
import type { PaletteCommand } from "../chrome/command-palette";
import { money, type Project, routes } from "../control/ledger";
import { currentRun, previousRun, type RunId } from "../workflow/docs-refresh";
import type { bandData } from "./band";
import type { Resource } from "./collection";
import { type Page, pages } from "./dashboard";
import type { Scope } from "./projects";
import { hosts, type Work } from "./work";

export interface Destination extends PaletteCommand {
  filter?: Filter;
  index?: number;
  page?: Page;
  preview?: readonly string[];
  run?: RunId;
  scope?: Scope;
}

const destinations: [Page, string][] = [
  ["home", "Activity & approvals"],
  ["q", "Runs, jobs & queue"],
  ["library", "Workflows & skills"],
  ["artifacts", "Files & outputs"],
  ["r", "Hosts & sandboxes"],
  ["usage", "Spend & agent time"],
  ["insights", "Performance & autonomy"],
  ["settings", "Display preferences"],
];
const main: Destination[] = destinations.map(([page, shortcut]) => ({
  category: "Page",
  id: page,
  label: pages[page],
  page,
  shortcut,
}));
const details: Page[] = ["b", "c", "p", "t", "l", "a"];

interface SearchData {
  agents: (keyof typeof routes)[];
  artifacts: Resource[];
  band: ReturnType<typeof bandData>;
  library: Resource[];
  projects: Project[];
  scopes: Scope[];
  work: Work[];
}

const space = /\s+/;
export function searchItems(data: SearchData, query: string) {
  const terms = query.toLowerCase().trim().split(space);
  const [first] = terms;
  if (!first) {
    return main;
  }
  const items: Destination[] = [
    ...main,
    ...details.map((page) => ({
      category: "View",
      id: page,
      label: pages[page],
      page,
    })),
  ];
  for (const filter of filters) {
    if (filter !== "All" && filter !== "Artifacts") {
      items.push({
        category: "Feed",
        filter,
        id: `feed-${filter}`,
        label: filter,
        page: "home",
        shortcut: "Dashboard",
      });
    }
  }
  for (const page of ["library", "artifacts"] as const) {
    for (const [index, item] of data[page].entries()) {
      items.push({
        category: item.kind,
        id: page + index,
        index,
        label: item.name,
        page,
        preview: [item.description, ...item.lines],
        shortcut: item.workspace,
      });
    }
  }
  items.push(...runItems(data));
  for (const [index, name] of data.agents.entries()) {
    items.push({
      category: "Agent",
      id: `agent${index}`,
      index,
      label: name,
      page: "a",
      preview: [
        routes[name].join(" · "),
        ...data.work
          .filter((row) => row.agent === name)
          .map((row) => `${row.project} · ${row.task} · ${row.state}`),
      ],
      shortcut: routes[name].join(" · "),
    });
  }
  data.projects.forEach((project, index) => {
    for (const name of hosts[project].sandboxes) {
      items.push({
        category: "Sandbox",
        id: `sandbox${project}${name}`,
        index,
        label: name,
        page: "r",
        preview: [
          `${project} · ${hosts[project].pool}`,
          `Workspace agents · ${hosts[project].agents.join(", ")}`,
        ],
        shortcut: project,
      });
    }
  });
  for (const [index, item] of data.band.items.entries()) {
    items.push({
      category: "Task",
      id: `task${index}`,
      index,
      label: item.name,
      page: "b",
      preview: [
        item.task?.result ?? "Direct charge outside a task.",
        `${money(item.spend)} · ${item.rows.reduce((n, row) => n + row.minutes, 0)} agent min`,
        [...new Set(item.rows.map((row) => row.agent))].join(" · "),
      ],
      shortcut: `${item.project} · Usage`,
    });
  }
  for (const scope of data.scopes) {
    items.push({
      category: "Workspace",
      id: `scope${scope}`,
      label: scope === "all" ? "Global" : scope,
      preview:
        scope === "all"
          ? data.scopes.filter((key) => key !== "all")
          : [
              hosts[scope].pool,
              `Agents · ${hosts[scope].agents.join(", ")}`,
              `Sandboxes · ${hosts[scope].sandboxes.join(", ")}`,
            ],
      scope,
      shortcut: "Switch",
    });
  }
  const providers = new Set(
    data.band.items.flatMap((item) =>
      item.rows.map((row) => routes[row.agent][0])
    )
  );
  for (const provider of providers) {
    items.push({
      category: "Provider",
      id: `provider-${provider}`,
      label: provider,
      page: "usage",
      preview: [
        ...new Set(
          data.band.items.flatMap((item) =>
            item.rows
              .filter((row) => routes[row.agent][0] === provider)
              .map((row) => `${row.agent} · ${routes[row.agent][1]}`)
          )
        ),
      ],
      shortcut: "Usage",
    });
  }
  const matches = items.filter((item) => {
    const fields = [
      item.label,
      item.category,
      item.shortcut,
      ...(item.scope ? [] : (item.preview ?? [])),
    ]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => fields.includes(term));
  });
  const score = (item: Destination) => {
    const name = item.label.toLowerCase();
    if (name === terms.join(" ")) {
      return 0;
    }
    if (name.startsWith(first)) {
      return 1;
    }
    return name.includes(first) ? 2 : 3;
  };
  return matches.sort((a, b) => score(a) - score(b));
}

function runItems(data: SearchData) {
  const items: Destination[] = [];
  for (const [index, row] of data.work.entries()) {
    items.push({
      category: row.run === "Scheduled" ? "Schedule" : "Run",
      id: `run${index}`,
      index,
      label: row.task,
      page: "q",
      preview: [
        row.detail,
        `${row.state} · ${row.workflow} · ${row.agent}`,
        row.jobs.join(" → "),
      ],
      run: row.run === currentRun ? currentRun : undefined,
      shortcut: `${row.project} · ${row.run}`,
    });
  }
  if (data.projects.includes("foundry")) {
    items.push({
      category: "Run",
      id: previousRun,
      label: "CLI reference",
      preview: [
        "Completed · Docs Refresh",
        "Pushed the reference to docs/cli.",
      ],
      run: previousRun,
      shortcut: `foundry · ${previousRun}`,
    });
  }
  return items;
}
