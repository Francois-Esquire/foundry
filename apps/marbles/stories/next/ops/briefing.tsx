import { glyph, ink } from "./ink";
import { ledger, stats, tasks } from "./ledger";
import { autonomous, firstPass } from "./operations";
import { clock, type Lane } from "./scenario";
import { type Context, Note, type Row, type Sheet, type View } from "./sheet";

function events(lanes: Lane[]) {
  return lanes
    .flatMap((lane) =>
      lane.events.map((event) => ({ ...event, workspace: lane.name }))
    )
    .sort((a, b) => b.minute - a.minute);
}

export function briefing(lanes: Lane[], width: number): Sheet {
  const all = events(lanes);
  const byKind = (kind: string) => all.filter((event) => event.kind === kind);
  const asks = byKind("ask");
  const results = byKind("result");
  const running = byKind("live");
  const failures = byKind("failure");
  const { count } = stats(ledger);
  const rows: Row[] = [];
  function add(
    view: View,
    color: string,
    plot: string,
    short: string,
    more: string,
    headline: string,
    body: string
  ) {
    rows.push({
      detail: <Note title={headline}>{body}</Note>,
      line: (
        <>
          <span fg={color}>{view.padEnd(15)}</span>
          {width >= 61 && <span fg={color}>{plot.padEnd(17)}</span>}
          {short}
          {width >= 94 && (
            <span fg={ink.muted}>
              {" ".repeat(Math.max(1, 26 - short.length))}
              {more}
            </span>
          )}
        </>
      ),
      name: view,
      to: view === "Activity" ? { event: running[0]?.id, view } : { view },
    });
  }
  const lead = asks.at(-1);
  add(
    "Attention",
    ink.ask,
    "◆ ".repeat(asks.length) + "× ".repeat(failures.length),
    `${asks.length} decision${asks.length === 1 ? "" : "s"} · ${failures.length} failure`,
    "Oldest request first",
    lead?.title ?? "No unanswered requests",
    lead?.body ?? "Typecheck Guard needs investigation."
  );
  add(
    "Activity",
    ink.live,
    "●──◆┄┄│──◉  ○",
    `${running.length} running · 2 due`,
    "Next at 14:36",
    running.map((item) => item.source).join(" · "),
    "Follow the last 30 minutes and the next ten across four workspaces."
  );
  add(
    "Output",
    ink.result,
    "● ".repeat(results.length),
    `${results.length} results`,
    "Feed · reports · diffs",
    results[0]?.title ?? "Recent output",
    results[0]?.body ?? ""
  );
  add(
    "Progress",
    ink.result,
    `${"━".repeat(count)}◉◆`,
    `${count} of ${tasks.length} delivered`,
    "Last 30 days",
    "Locale fallback is blocked",
    "Cache isolation is running. The editor team needs to confirm the locale."
  );
  add(
    "Quality",
    ink.live,
    "● ● ● ● ● ● ↻ ↻",
    `${firstPass} first pass`,
    "Last 30 days",
    "One regression escaped review",
    "Compare first-pass delivery and revisions with the tasks that reopened."
  );
  add(
    "Autonomy",
    ink.answered,
    "● ● ● ● ● ○ ○ ○",
    `${autonomous} independent`,
    "Last 30 days",
    "Three deliveries needed a human",
    "Inspect five levels of delegation and the decision record."
  );
  add(
    "Capacity",
    ink.ask,
    "━━━━━━━━━━╸··",
    "16% Codex left",
    "Resets in 48m",
    "Account and worker limits",
    "Compare provider windows, queue slots and sandbox occupancy."
  );
  add(
    "Health",
    ink.failure,
    "▪▪▪▪▪▪▪▪▪▪▪×",
    "1 monitor failing",
    "Last 12 checks",
    "Typecheck Guard · spyglass",
    "The latest check failed in viewer.ts. Inspect the log and the previous check."
  );
  add(
    "Environments",
    ink.result,
    "◉ ──┬─ ○ ── ○",
    "4 workspaces",
    "Local + 2 remote hosts",
    "Local and remote · concept",
    "Inspect each project, its budget owner and the executions behind its spend."
  );
  return {
    rows,
    subtitle: "Docs changed two flags. A typecheck failed in spyglass.",
    title: `Since 14:00  /  ${results.length} results · ${asks.length} decision${asks.length === 1 ? "" : "s"} waiting`,
  };
}

export function feed(lanes: Lane[], { route, width }: Context): Sheet {
  const output = route.view === "Output";
  const items = events(lanes).filter((item) =>
    output
      ? item.kind === "result"
      : item.kind === "ask" || item.kind === "failure"
  );
  if (!output) {
    items.sort(
      (a, b) =>
        Number(a.kind === "failure") - Number(b.kind === "failure") ||
        a.minute - b.minute
    );
  }
  return {
    rows: items.map((item) => ({
      detail: (
        <Note title={item.title}>
          {item.body}
          {"\n"}
          <span fg={ink.result}>{item.evidence?.name ?? item.source}</span>
        </Note>
      ),
      line: (
        <>
          <span fg={ink[item.kind]}>{glyph[item.kind]} </span>
          {clock(item.minute)} {item.workspace.padEnd(11)}
          {item.label.padEnd(20)}
          {width >= 69 && item.source}
        </>
      ),
      name: item.id,
      to: { event: item.id, view: "Activity" },
    })),
    subtitle: output
      ? "Feed · 14:00 to 14:30 · newest first"
      : "Oldest requests first · then operational failures",
    title: output ? "While you were away" : "Decisions and exceptions",
  };
}
