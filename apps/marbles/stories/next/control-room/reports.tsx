import { useCallback } from "react";
import { Button, ink } from "../control/ink";
import { delivered, money, rank } from "../control/ledger";
import { meter } from "../control/sheet";
import { type Open, type Page, pages } from "./dashboard";
import { Note, Title } from "./parts";
import type { Portfolio } from "./projects";

function Links({ open, targets }: { open: Open; targets: Page[] }) {
  const visit = useCallback((value: string) => open(value as Page), [open]);
  return (
    <box columnGap={3} flexDirection="row" flexWrap="wrap">
      {targets.map((target) => (
        <Button
          color={ink.result}
          key={target}
          label={`${pages[target]} ›`}
          run={visit}
          value={target}
        />
      ))}
    </box>
  );
}

interface Props {
  model: Portfolio;
  open: Open;
  width: number;
}
export function Usage({ model, open, width }: Props) {
  const { rows, portfolio, minutes } = model;
  const budget = model.reports.reduce((sum, item) => sum + item.budget, 0);
  return (
    <box flexShrink={0} gap={1}>
      <Title meta="Last 30 days" name="Usage" />
      <Note>
        <text fg={ink.paper}>
          <strong>{money(portfolio.spend)}</strong> of {money(budget)} ·{" "}
          {minutes} agent min
        </text>
        <text fg={ink.next}>
          {money(portfolio.estimated)} estimated · {portfolio.mean} per delivery
        </text>
      </Note>
      <Links open={open} targets={["c", "b", "p"]} />
      {(["Provider", "Agent"] as const).map((group) => (
        <box flexShrink={0} key={group}>
          <Title meta="Time     Spend" name={group} />
          {rank(rows, group).map((item) => (
            <box
              flexDirection="row"
              flexWrap="wrap"
              justifyContent="space-between"
              key={item.name}
            >
              <text fg={ink.next}>{item.name.padEnd(12)}</text>
              {width >= 40 && (
                <text>
                  {meter(
                    item.cents,
                    portfolio.spend,
                    width - 30,
                    group === "Provider" ? ink.result : ink.live
                  )}
                </text>
              )}
              <text fg={ink.paper}>
                {String(
                  item.items.reduce((sum, row) => sum + row.minutes, 0)
                ).padStart(5)}
                m{money(item.cents).padStart(10)}
              </text>
            </box>
          ))}
        </box>
      ))}
    </box>
  );
}

export function Insights({ model, open }: Props) {
  const done = delivered(model.rows);
  const first = model.reports.reduce((sum, item) => sum + item.first, 0);
  const manual = done.filter((item) => item.touch);
  return (
    <box flexShrink={0} gap={1}>
      <Title meta="Last 30 days" name="Insights" />
      <Note color={ink.live}>
        <text fg={ink.paper}>
          {done.length} delivered · {first} first pass
        </text>
        <text fg={ink.next}>
          {done.length - manual.length} without human input ·{" "}
          {done.filter((item) => item.regression).length} regressions
        </text>
      </Note>
      <Links open={open} targets={["l"]} />
      <Title name="Where people stepped in" />
      {!manual.length && (
        <text fg={ink.muted}>No interventions on delivered work.</text>
      )}
      {manual.map((item) => (
        <box key={item.name}>
          <text fg={ink.paper}>
            {item.name} <span fg={ink.muted}>{item.project}</span>
          </text>
          <text fg={ink.next}>{item.touch}</text>
        </box>
      ))}
    </box>
  );
}
