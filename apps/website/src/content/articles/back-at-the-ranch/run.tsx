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
    checks: "Passed. Lint, types and tests exit zero on a fresh checkout.",
    label: "Checks and review pass",
    result: "Waiting at the gate for your decision.",
    review: "No blockers from either reviewer.",
  },
  {
    attempt: 1,
    checks: "Passed. Lint, types and tests exit zero on a fresh checkout.",
    label: "A reviewer objects",
    result:
      "Task reopened with the finding attached. Attempt two starts from it.",
    review:
      "export.ts:14 An empty selection joins an undefined row below the header.",
  },
  {
    attempt: 3,
    checks:
      "Failed at bun run test. Expected a header with no trailing blank line.",
    label: "Three attempts fail",
    result: "Stopped. The task is tagged needs-owner and waits for you.",
    review: "Skipped. The checks failed, so no reviewer was called.",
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
      decide(`Rejected. The task reopens with your note: "${note}"`);
    }
  }, []);
  const changeRun = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    select(Number(event.target.value));
    decide("");
  }, []);
  const approve = useCallback(() => {
    focusTarget.current = "reset";
    decide(
      "Approved. The ship step pushes this exact commit and completes the task."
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
          <small>Brief · Attempt {history.attempt} of 3</small>
          <p>
            Export drops the last row. A 100 row export has 100 rows. An empty
            export still has the header.
          </p>
          {index === 2 && (
            <p>
              The last attempt was sent back. An empty export ends with a blank
              line.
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
          <dt>Checks</dt>
          <dd>{history.checks}</dd>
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
              Approve this commit
            </button>
            <button className="text-link" disabled={!mounted} type="submit">
              Reject with a note ↗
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
