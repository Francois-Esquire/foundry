import { type ChangeEvent, useCallback, useId, useState } from "react";

const days = ["Mon", "Tue", "Wed", "Thu", "Fri"];
const reviews = 4;
const tickets = 40;

function week(agents: number, limited: boolean, incident: boolean) {
  let waiting = 0;
  let remaining = tickets;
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

function KiteRow({ checked, waiting }: { checked: number; waiting: number }) {
  const id = useId();
  return (
    <span aria-hidden="true" className="kite-row">
      <svg aria-hidden="true" className="kite-shape" height="0" width="0">
        <defs>
          <g id={id}>
            <path d="M0-14Q6-8 12-6L0 16-12-6Q-5-8 0-14Z" />
            <path d="M0-14V16M-12-6Q0-10 12-6" strokeWidth="1" />
            <path
              d="M0 16q-7 5-5 10t-5 5M-9 20l8 6-1-5-7 4Z"
              fill="none"
              strokeWidth="1.3"
            />
          </g>
        </defs>
      </svg>
      {Array.from({ length: checked + waiting }, (_, i) => {
        const key = `${id}-${i}`;
        return (
          <svg
            aria-hidden="true"
            fill={i < checked ? "currentColor" : "var(--paper)"}
            key={key}
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.6"
            viewBox="-24 -20 43 54"
          >
            <use
              href={`#${id}`}
              transform={`rotate(${[22, 14, 19, 27][i % 4]})`}
            />
          </svg>
        );
      })}
    </span>
  );
}

export function StringStudy() {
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
    <div className="study-string">
      <label className="reel">
        <span>
          {agents} coding {agents === 1 ? "agent" : "agents"}
        </span>
        <span className="kite-string">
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
            aria-label="Coding agents"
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
          work in flight to four patches
        </label>
        <label>
          <input checked={incident} onChange={interrupt} type="checkbox" /> Skip
          Wednesday’s reviews
        </label>
      </div>
      <div className="week">
        {afternoons.map((row) => (
          <div className="afternoon" key={row.day}>
            <span>{row.day}</span>
            <KiteRow checked={row.checked} waiting={row.waiting} />
            <span className="reviewed">{row.checked} reviewed, </span>
            <span>{row.waiting} waiting</span>
          </div>
        ))}
      </div>
      <p className="friday" role="status">
        By Friday, <strong>{finished}</strong> reviewed,{" "}
        <strong>{waiting}</strong> waiting and <strong>{remaining}</strong>{" "}
        unstarted.
      </p>
    </div>
  );
}
