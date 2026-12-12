import { type ChangeEvent, useCallback, useState } from "react";

const night = [
  [
    "6 pm",
    "Jo offered her projector. Sam has a white sheet.",
    "Collect the sheet from Sam.",
  ],
  [
    "8 pm",
    "Lee found a second projector in the attic.",
    "Ask Lee to keep it as a spare.",
  ],
  [
    "10 pm",
    "Sam measured the sheet. It’s only a pillowcase.",
    "We need a screen.",
  ],
  [
    "7 am",
    "The library has a screen. Pickup ends at noon.",
    "Who can bring a car before noon?",
  ],
] as const;
export default function Clock() {
  const [time, setTime] = useState(0);
  const change = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => setTime(e.target.valueAsNumber),
    []
  );
  const [hour, message, decision] = night[time];
  return (
    <div className="night">
      <label>
        Friday evening to Saturday morning
        <input
          aria-valuetext={hour}
          max={night.length - 1}
          min={0}
          onChange={change}
          type="range"
          value={time}
        />
      </label>
      <div role="status">
        <svg
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 120 120"
        >
          <circle cx="60" cy="60" r="56" strokeWidth="1.5" />
          <circle cx="60" cy="60" r="53" />
          {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((tick) => (
            <path
              d="M60 10v6"
              key={tick}
              strokeWidth={tick % 3 ? 1 : 3}
              transform={`rotate(${tick * 30} 60 60)`}
            />
          ))}
          <path d="M60 62V20" strokeWidth="2" />
          <path
            d="M60 63V32"
            strokeWidth="4"
            transform={`rotate(${[6, 8, 10, 7][time] * 30} 60 60)`}
          />
          <circle cx="60" cy="60" fill="currentColor" r="3" />
        </svg>
        <p>
          <em>{hour}</em> {message}
        </p>
        <p>{decision}</p>
      </div>
    </div>
  );
}
