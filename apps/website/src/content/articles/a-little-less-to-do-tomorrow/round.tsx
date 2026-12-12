import { useCallback, useState } from "react";

export default function Round() {
  const [skip, setSkip] = useState(false);
  const [sort, setSort] = useState(false);
  const [review, setReview] = useState(true);
  const toggleSkip = useCallback(() => setSkip((v) => !v), []);
  const toggleSort = useCallback(() => setSort((v) => !v), []);
  const toggleReview = useCallback(() => setReview((v) => !v), []);
  const calls = ((skip ? 0 : 2) + (sort ? 0 : 3) + 1) * (review ? 2 : 1);
  return (
    <div className="round">
      <fieldset>
        <legend>Six mornings at the kitchen table</legend>
        <label>
          <input checked={skip} onChange={toggleSkip} type="checkbox" /> Skip
          the two repeat pages
        </label>
        <label>
          <input checked={sort} onChange={toggleSort} type="checkbox" /> Let
          code handle the three new lists of boxes
        </label>
        <label>
          <input checked={review} onChange={toggleReview} type="checkbox" /> Get
          a second opinion on every draft
        </label>
      </fieldset>
      <output>
        {calls} model {calls === 1 ? "call" : "calls"} this week
      </output>
    </div>
  );
}
