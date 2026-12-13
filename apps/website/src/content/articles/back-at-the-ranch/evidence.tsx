import { useId } from "react";

const drawings = [
  {
    label: "Brief",
    path: "M14 21 48 12 70 30 59 60 24 63Zm0 0 28 14 28-5M24 63l13-32m22 29L46 35M16 23l9 38 32-3m-29-40 6-9 24 4 3 10m-40 4 7 8m-6-5 5 9m-3-5 4 9m-1-5 2 7m29 9 9-20m-10 16 6-13m-9 10 4-9m-19-4 4 5 6-5",
  },
  {
    label: "Patch",
    path: "M14 55 52 12l9 8-39 43-13 4Zm0 0 8 8m-10-1 4 3m-6 1 4-2m3-6 38-43m-35 46 39-42m-9-4 8 8m-11-5 9 8m-4-13 4-4q3-3 9 6l-4 5M31 60q11-6 29-5m-36 9q19-3 39-2m-18 4h10m-20-13 15-4",
  },
  {
    label: "Checks",
    path: "M42 7a19 19 0 1 0 2 38A19 19 0 0 0 42 7Zm-1 3a16 16 0 1 0 4 32 16 16 0 1 0-4-32M29 26q1-9 11-12m-7 12 7 7 13-15m-27 21-6 8 5 4 7-9m-12 4L6 62q-4 7 5 8l16-19m-6-2L7 66m16-16L10 66m14-13L11 68m40-30q8-6 6-16",
  },
];

export function Evidence() {
  const name = useId();
  return (
    <fieldset className="evidence">
      <legend>Inspect the run</legend>
      {drawings.map(({ label, path }, i) => (
        <label key={label}>
          <input
            defaultChecked={i === 1}
            name={name}
            type="radio"
            value={label}
          />
          <svg
            aria-hidden="true"
            fill="none"
            height="64"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.45"
            viewBox="0 0 78 78"
            width="66"
          >
            <path d={path} />
          </svg>
          {label}
        </label>
      ))}
    </fieldset>
  );
}
