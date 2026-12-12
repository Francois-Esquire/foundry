import {
  type ChangeEvent,
  type SubmitEvent,
  useCallback,
  useId,
  useState,
} from "react";
import { Evidence } from "./evidence";

const cases = [
  {
    attempt: 1,
    label: "Both checks pass",
    result: "Ready for your approval.",
    review:
      "All 100 orders appear once. An empty selection still produces a header.",
  },
  {
    attempt: 1,
    label: "A reviewer objects",
    result: "Back to the builder for attempt two.",
    review:
      "An empty selection writes “undefined” below the header. Add an empty export test.",
  },
  {
    attempt: 3,
    label: "Three attempts fail",
    result: "Stop here. The task needs an owner.",
    review:
      "The empty export still includes a blank record. The last two patches fixed only the reported input.",
  },
];

export function Run() {
  const [index, select] = useState(0);
  const [decision, decide] = useState("");
  const name = useId();
  const history = cases[index];
  const passed = index === 0;
  const sendBack = useCallback((event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const note = String(new FormData(event.currentTarget).get("note")).trim();
    if (note) {
      decide(`Returned to the builder with your note. “${note}”`);
    }
  }, []);
  const changeRun = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    select(Number(event.target.value));
    decide("");
  }, []);
  const approve = useCallback(() => {
    decide(
      "Approved. Marbles would push this commit and open the pull request."
    );
  }, []);
  const reset = useCallback(() => {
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
          <small>Builder’s brief · Attempt {history.attempt} of 3</small>
          <p>
            Reproduce the missing last order. Export all selected orders once,
            keep the header and add a regression test. Commit the fix in your
            worktree.
          </p>
          {index === 2 && (
            <p>
              The last reviewer asked for a header on its own when the selection
              is empty.
            </p>
          )}
        </div>
        <div className="patch">
          <small>export.ts · Attempt {history.attempt} of 3</small>
          <pre>
            <code>
              <del>− const orders = rows.slice(0, -1)</del>
              {"\n"}
              <ins>+ const orders = rows</ins>
              {passed && <ins>{"\n"}+ if (!orders.length) return header</ins>}
              {index === 2 && (
                <ins>
                  {"\n"}+ if (!orders.length) return header + {'"\\n\\n"'}
                </ins>
              )}
            </code>
          </pre>
        </div>
        <dl className="checks">
          <dt>Test suite</dt>
          <dd>
            {index === 2
              ? "Failed. Expected a header only."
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
              maxLength={180}
              name="note"
              pattern={".*\\S.*"}
              placeholder="What should change?"
              required
            />
          </label>
          <div className="actions">
            <button className="button" onClick={approve} type="button">
              Approve this patch
            </button>
            <button className="text-link" type="submit">
              Send back with note ↗
            </button>
          </div>
        </form>
      )}
      {decision && (
        <button className="text-link" onClick={reset} type="button">
          Try another decision ↺
        </button>
      )}
      <small>Simulation only. Nothing is sent or saved.</small>
    </div>
  );
}
