import type { ReactNode } from "react";
import { sample } from "../activity-feed/sample";
import { Button, ink } from "../control/ink";
import { Pick } from "../control-room/parts";
import { type DocsRun, push, review, verify } from "./docs-refresh";

const diff = sample.find((item) => item.id === "diff");
function Message({
  children,
  title,
  color = ink.result,
  mark = "●",
}: {
  children: ReactNode;
  title: string;
  color?: string;
  mark?: string;
}) {
  return (
    <box flexShrink={0} marginBottom={1}>
      <text fg={color}>
        <strong>
          {mark} {title}
        </strong>
      </text>
      <box
        border={["left"]}
        borderColor={ink.rule}
        flexShrink={0}
        paddingLeft={1}
      >
        {children}
      </box>
    </box>
  );
}
function Disclosure({
  label,
  show,
  toggle,
  children,
}: {
  label: string;
  show: boolean;
  toggle: () => void;
  children: ReactNode;
}) {
  return (
    <box flexShrink={0}>
      <Button
        color={ink.next}
        label={`${show ? "▾" : "▸"} ${label}`}
        run={toggle}
      />
      {show && (
        <box backgroundColor={ink.row} flexShrink={0} paddingX={1}>
          {children}
        </box>
      )}
    </box>
  );
}

export function StepThread({
  run,
  index,
  open,
  diffOpen,
  toolsOpen,
  toggleDiff,
  toggleTools,
  approve,
  hold,
}: {
  run: DocsRun;
  index: number;
  open: (index: number) => void;
  diffOpen: boolean;
  toolsOpen: boolean;
  toggleDiff: () => void;
  toggleTools: () => void;
  approve: () => void;
  hold: () => void;
}) {
  const current = run.rows[index] ?? run.rows[verify];
  if (index === 0) {
    return (
      <>
        <Message color={ink.answered} mark="◇" title="Requested by you">
          <text fg={ink.paper}>
            Update the CLI reference to match the current command help.
          </text>
        </Message>
        <Message title="Researcher">
          <text fg={ink.paper}>{current.detail}</text>
          <Disclosure
            label="flags.json · 4 entries"
            show={toolsOpen}
            toggle={toggleTools}
          >
            <text fg={ink.next}>
              {
                "--workspace   description changed\n--json        new flag\n--help        example changed\n--version     example changed"
              }
            </text>
          </Disclosure>
        </Message>
        <Pick
          color={ink.result}
          index={1}
          label="Open Write diff →"
          select={open}
        />
      </>
    );
  }
  if (index === push) {
    return (
      <>
        <Message mark="⑂" title="Prerequisites">
          {[verify, review].map((i) => {
            const step = run.rows[i];
            return (
              step && (
                <Pick
                  color={step.color}
                  index={i}
                  key={step.name}
                  label={`${step.mark} ${step.name} · ${step.label} →`}
                  select={open}
                />
              )
            );
          })}
        </Message>
        <Message
          color={current.color}
          mark={current.mark}
          title={current.agent}
        >
          <text fg={ink.paper}>{current.detail}</text>
        </Message>
      </>
    );
  }
  const file = (
    <Disclosure
      label="cli-flags.diff  +2 −1"
      show={diffOpen}
      toggle={toggleDiff}
    >
      {diff?.steps?.map((line) => (
        <text fg={line.startsWith("−") ? ink.failure : ink.live} key={line}>
          {line}
        </text>
      ))}
    </Disclosure>
  );
  if (index === 1) {
    return (
      <>
        <Message title="From Read flags">
          <text fg={ink.paper}>flags.json · 4 changes</text>
        </Message>
        <Message title="Writer">
          <text fg={ink.paper}>{current.detail}</text>
          {file}
        </Message>
        <Message color={ink.answered} mark="⑂" title="Two branches">
          <Pick
            color={run.rows[verify].color}
            index={verify}
            label="Test examples →"
            select={open}
          />
          <Pick
            color={run.rows[review].color}
            index={review}
            label="Review diff →"
            select={open}
          />
        </Message>
      </>
    );
  }
  return (
    <>
      <Message title="From Write diff">{file}</Message>
      {index === review ? (
        <Review approve={approve} hold={hold} run={run} />
      ) : (
        <Verification
          run={run}
          toggleTools={toggleTools}
          toolsOpen={toolsOpen}
        />
      )}
    </>
  );
}

function Review({
  run,
  approve,
  hold,
}: {
  run: DocsRun;
  approve: () => void;
  hold: () => void;
}) {
  if (run.declined) {
    return (
      <Message color={ink.failure} mark="×" title="Declined">
        <text fg={ink.paper}>{run.rows[review].detail}</text>
      </Message>
    );
  }
  return (
    <>
      <Message title="Reviewer">
        <text fg={ink.paper}>
          The changes match the CLI help. Only the generated reference will be
          pushed.
        </text>
      </Message>
      {run.approved ? (
        <Message color={ink.live} mark="✓" title="Approved once">
          <text fg={ink.paper}>
            One push to docs/cli.{" "}
            {run.passed
              ? "Verification passed."
              : "Still waiting for Test examples."}
          </text>
        </Message>
      ) : (
        <Message
          color={ink.ask}
          mark="◆"
          title={run.held ? "On hold" : "Approval requested"}
        >
          <box
            backgroundColor="#2d251c"
            flexShrink={0}
            id="docs-decision"
            paddingX={1}
          >
            <text fg={ink.paper}>Allow one push to docs/cli?</text>
            <box
              columnGap={2}
              flexDirection="row"
              flexShrink={0}
              flexWrap="wrap"
            >
              <Button color={ink.ask} label="1 Approve once" run={approve} />
              {!run.held && (
                <Button color={ink.next} label="2 Hold" run={hold} />
              )}
            </box>
          </box>
        </Message>
      )}
    </>
  );
}
function Verification({
  run,
  toolsOpen,
  toggleTools,
}: {
  run: DocsRun;
  toolsOpen: boolean;
  toggleTools: () => void;
}) {
  const step = run.rows[verify];
  return (
    <>
      <Message color={step.color} mark={step.mark} title="Verifier">
        <text fg={ink.paper}>
          I ran the examples against the local CLI.{" "}
          {run.passed
            ? "All six match the reference."
            : "I’m checking the last example against the JSON schema."}
        </text>
        <Disclosure
          label={`Run examples · ${run.passed ? "6 passed" : "5 of 6 passed"}`}
          show={toolsOpen}
          toggle={toggleTools}
        >
          <text fg={ink.next}>
            {"✓ version    ✓ help    ✓ list\n✓ workspace  ✓ inspect  "}
            {run.passed ? "✓" : "◉"} JSON output
          </text>
        </Disclosure>
      </Message>
      {run.guidance.map((turn) => (
        <Message
          color={ink.answered}
          key={turn.id}
          mark="◇"
          title="You · steering"
        >
          <text fg={ink.paper}>{turn.text}</text>
        </Message>
      ))}
      {run.passed ? (
        <Message title="Verification complete">
          <text fg={ink.paper}>verification.json · 6 passed</text>
        </Message>
      ) : (
        run.guidance.length > 0 && (
          <Message color={ink.live} mark="↳" title="Verifier">
            <text fg={ink.paper}>
              Received. I’m rechecking the examples with your guidance.
            </text>
          </Message>
        )
      )}
    </>
  );
}
