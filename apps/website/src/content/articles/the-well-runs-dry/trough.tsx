import { type ChangeEvent, useCallback, useState } from "react";

const reserve = 2;
export function Trough() {
  const [water, setWater] = useState(5);
  const [twice, setTwice] = useState(false);
  const change = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => setWater(e.target.valueAsNumber),
    []
  );
  const review = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => setTwice(e.target.checked),
    []
  );
  const needed = twice ? 2 : 1;
  const level = 120 - water * 10;
  const pause =
    twice && water === reserve + 1
      ? "One pass fits. A second would dip into Friday's reserve."
      : "Let it wait. Keep what is left for Friday.";
  const left = water - needed;
  return (
    <div className="trough">
      <svg
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        viewBox="0 0 620 166"
      >
        <defs>
          <pattern
            height="17"
            id="water-ink"
            patternUnits="userSpaceOnUse"
            width="69"
          >
            <path
              d="M0 5q13 2 27 0t42 0M11 11h17m3 1 24-1M45 15l17-1"
              strokeWidth=".8"
            />
          </pattern>
        </defs>
        <path d="M62 31Q240 26 551 31l28 16-543 1Z" strokeWidth="2" />
        {water > 0 && (
          <path
            d={`M65 ${level}q121 -4 244 0t242 0v${120 - level}H65Z`}
            fill="url(#water-ink)"
          />
        )}
        <path d="M55 100h503" strokeDasharray="4 6" />
        <g fill="var(--paper)" strokeWidth="2">
          <path d="m36 48 18-4 28 77-6 14-17-2Zm543-1-22-4-24 81 8 11 17-3Z" />
          <path d="M48 113q155 5 516-1l-3 22q-308 6-508 0Z" />
          <path d="m76 28 14 1 3 119-18 2Zm449 1 15-1 2 122-19-1Z" />
        </g>
        <path d="m78 34 1 108m3-74 3 77m2-103 1 37m439 65 4-104m4 64 2-63m0 67v36M37 49l26 76m512-77-22 77M93 120l151 1m87 6 193-3m-427 6 80 1M38 148l69 2m397 2 70-1M28 144q17-1 29 3m-23 0-6-16m9 12 1-20m-1 16 10-14m534 22 9-32-2 23 17-17m-39 28-5-11m8 5 6-21m-1 20 8-13" />
        {[0, 1, 2, 3, 4, 5, 6].map((mark) => (
          <path d={`M95 ${120 - mark * 10}h${mark % 2 ? 7 : 17}`} key={mark} />
        ))}
      </svg>
      <span>Five pails, one pass.</span>
      <label>
        Water left{" "}
        <input
          aria-label="Water left"
          aria-valuetext={`${water} ${water === 1 ? "pail" : "pails"}`}
          max={6}
          min={0}
          onChange={change}
          type="range"
          value={water}
        />
        {water} {water === 1 ? "pail" : "pails"}
      </label>
      <label>
        <input checked={twice} onChange={review} type="checkbox" />
        Ask for a second pass
      </label>
      <p role="status">
        {left >= reserve
          ? `Go ahead. You will have ${left} pails left.`
          : pause}
      </p>
    </div>
  );
}
