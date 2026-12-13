import {
  type ChangeEvent,
  type SubmitEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Evidence } from "./evidence";

const cases = [
  {
    attempt: 1,
    label: "Both checks pass",
    result: "Ready for your approval.",
    review:
      "All 100 orders appear once. An empty selection still outputs the CSV header cleanly.",
  },
  {
    attempt: 1,
    label: "A reviewer objects",
    result: "Returned to the builder for attempt two.",
    review:
      "An empty selection joins an undefined row below the header. Add an empty-export test.",
  },
  {
    attempt: 3,
    label: "Three attempts fail",
    result: "Stopped. Handed back to the task owner.",
    review:
      "Empty export still appends a trailing blank line. The last two attempts patched only the reported input.",
  },
];

export function Run() {
  const [index, select] = useState(0);
  const [decision, decide] = useState("");
  const [mounted, setMounted] = useState(false);
  const focusTarget = useRef<"approve" | "reset" | null>(null);
  const approveButton = useRef<HTMLButtonElement>(null);
  const resetButton = useRef<HTMLButtonElement>(null);
  const name = useId();
  const history = cases[index];
  const passed = index === 0;

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (focusTarget.current === "reset" && decision) {
      resetButton.current?.focus();
      focusTarget.current = null;
    } else if (focusTarget.current === "approve" && !decision && passed) {
      approveButton.current?.focus();
      focusTarget.current = null;
    }
  }, [decision, passed]);

  const sendBack = useCallback((event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const note = String(new FormData(event.currentTarget).get("note")).trim();
    if (note) {
      focusTarget.current = "reset";
      decide(`Returned to the builder with your note: "${note}"`);
    }
  }, []);
  const changeRun = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    select(Number(event.target.value));
    decide("");
  }, []);
  const approve = useCallback(() => {
    focusTarget.current = "reset";
    decide(
      "Approved. The delivery step pushes this pinned commit and opens the pull request."
    );
  }, []);
  const reset = useCallback(() => {
    focusTarget.current = "approve";
    decide("");
  }, []);
  return (
    <div className="trial">
      <fieldset className="scenarios">
        <legend>Choose a run</legend>
        {cases.map(({ label }, i) => (
          <label key={label}>
            <input
              checked={i === index}
              name={name}
              onChange={changeRun}
              type="radio"
              value={i}
            />
            {label}
          </label>
        ))}
      </fieldset>
      <Evidence />
      <div className="record">
        <div className="brief">
          <small>Builder brief · Attempt {history.attempt} of 3</small>
          <p>
            Reproduce the dropped last order. Export every selected order once,
            keep the header row, and add a regression test in your worktree.
          </p>
          {index === 2 && (
            <p>
              The previous reviewer requested a header-only CSV when no rows are
              selected.
            </p>
          )}
        </div>
        <div className="patch">
          <small>export.ts · Attempt {history.attempt} of 3</small>
          <pre>
            <code>
              <del>- const orders = rows.slice(1, rows.length - 1);</del>
              {"\n"}
              <ins>+ const orders = rows.slice(1);</ins>
              {passed && <ins>{"\n"}+ if (!orders.length) return header;</ins>}
              {index === 2 && (
                <ins>{'\n+ if (!orders.length) return header + "\\n";'}</ins>
              )}
            </code>
          </pre>
        </div>
        <dl className="checks">
          <dt>Test suite</dt>
          <dd>
            {index === 2
              ? "Failed. Expected header with no trailing blank line."
              : "Passed. 100 orders in, 100 out."}
          </dd>
          <dt>Review</dt>
          <dd>{history.review}</dd>
        </dl>
        <p className="verdict" role="status">
          {decision || history.result}
        </p>
      </div>
      {passed && !decision && (
        <form onSubmit={sendBack}>
          <label>
            Review note
            <input
              disabled={!mounted}
              maxLength={180}
              name="note"
              pattern={".*\\S.*"}
              placeholder="What should change?"
              required
            />
          </label>
          <div className="actions">
            <button
              className="button"
              disabled={!mounted}
              onClick={approve}
              ref={approveButton}
              type="button"
            >
              Approve this patch
            </button>
            <button className="text-link" disabled={!mounted} type="submit">
              Send back with note ↗
            </button>
          </div>
        </form>
      )}
      {decision && (
        <button
          className="text-link"
          onClick={reset}
          ref={resetButton}
          type="button"
        >
          Try another decision ↺
        </button>
      )}
    </div>
  );
}
