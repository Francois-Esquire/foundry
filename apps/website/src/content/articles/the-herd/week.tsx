import { type ChangeEvent, useCallback, useId, useState } from "react";

const days = ["Mon", "Tue", "Wed", "Thu", "Fri"];
const reviews = 4;
const filed = 40;

function week(agents: number, limited: boolean, incident: boolean) {
  let waiting = 0;
  let remaining = filed;
  let finished = 0;
  const afternoons = days.map((day) => {
    const capacity = Math.min(agents, remaining);
    const started = limited
      ? Math.min(capacity, Math.max(0, reviews - waiting))
      : capacity;
    remaining -= started;
    waiting += started;
    const checked = incident && day === "Wed" ? 0 : Math.min(waiting, reviews);
    waiting -= checked;
    finished += checked;
    return { checked, day, waiting };
  });
  return { afternoons, finished, remaining, waiting };
}

function MarbleRow({ checked, waiting }: { checked: number; waiting: number }) {
  const id = useId();
  return (
    <span aria-hidden="true" className="marble-row">
      {Array.from({ length: checked + waiting }, (_, i) => {
        const key = `${id}-${i}`;
        const solid = i < checked;
        return (
          <svg
            aria-hidden="true"
            fill={solid ? "currentColor" : "var(--paper)"}
            key={key}
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.6"
            viewBox="-14 -14 28 28"
          >
            <circle r="10.5" />
            <path
              d="M-6-2q1-5 6-6"
              fill="none"
              stroke={solid ? "var(--paper)" : "currentColor"}
              strokeWidth="1.3"
            />
          </svg>
        );
      })}
    </span>
  );
}

export function Week() {
  const [agents, setAgents] = useState(6);
  const [limited, setLimited] = useState(false);
  const [incident, setIncident] = useState(false);
  const changeAgents = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => setAgents(e.target.valueAsNumber),
    []
  );
  const limit = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => setLimited(e.target.checked),
    []
  );
  const interrupt = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => setIncident(e.target.checked),
    []
  );
  const { afternoons, finished, waiting, remaining } = week(
    agents,
    limited,
    incident
  );
  const fraction = (agents - 1) / 7;
  return (
    <div className="study-week">
      <label className="reel">
        <span>
          {agents} {agents === 1 ? "builder" : "builders"}
        </span>
        <span className="reel-line">
          <svg
            aria-hidden="true"
            fill="none"
            preserveAspectRatio="none"
            stroke="currentColor"
            viewBox="0 0 700 48"
          >
            <path d="M0 8Q350 58 700 8" vectorEffect="non-scaling-stroke" />
          </svg>
          <i
            aria-hidden="true"
            style={{
              left: `${fraction * 100}%`,
              top: 8 + 100 * fraction * (1 - fraction),
            }}
          />
          <input
            aria-label="Builders"
            max="8"
            min="1"
            onChange={changeAgents}
            type="range"
            value={agents}
          />
        </span>
      </label>
      <div className="week-options">
        <label>
          <input checked={limited} onChange={limit} type="checkbox" /> Limit
          work in flight to four changes
        </label>
        <label>
          <input checked={incident} onChange={interrupt} type="checkbox" /> Skip
          Wednesday's approvals
        </label>
      </div>
      <div className="week">
        {afternoons.map((row) => (
          <div className="afternoon" key={row.day}>
            <span>{row.day}</span>
            <MarbleRow checked={row.checked} waiting={row.waiting} />
            <span className="reviewed">{row.checked} approved, </span>
            <span>{row.waiting} waiting</span>
          </div>
        ))}
      </div>
      <p className="friday" role="status">
        By Friday, <strong>{finished}</strong> approved,{" "}
        <strong>{waiting}</strong> waiting and <strong>{remaining}</strong>{" "}
        unstarted.
      </p>
    </div>
  );
}
