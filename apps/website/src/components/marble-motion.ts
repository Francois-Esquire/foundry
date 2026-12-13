// Marble centres, in the drawing's coordinates. Each drop lands against an end stop.
const start = [123, 78] as const;
const latch = [365, 358] as const;
const finish = [521, 379] as const;
type Point = readonly [number, number];

function roll(from: Point, to: Point, impact = false) {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const duration = Math.sqrt((dx * dx + dy * dy) / (1200 * dy));
  return {
    at(t: number) {
      const progress = (t / duration) ** 2;
      const bounce = impact
        ? Math.abs(Math.sin(27 * t)) * 16 * Math.exp(-10 * t)
        : 0;
      return [
        from[0] + dx * progress,
        from[1] + dy * progress - bounce,
      ] as const;
    },
    duration,
  };
}

function drop(from: Point, to: Point) {
  const duration = 0.19;
  return {
    at(t: number) {
      const p = t / duration;
      return [
        from[0] + (to[0] - from[0]) * p,
        from[1] + (to[1] - from[1]) * (0.2 * p + 0.8 * p * p),
      ] as const;
    },
    duration,
  };
}

const upper: Point = [426, 126];
const right: Point = [519, 197];
const middle: Point = [175, 249];
const left: Point = [81, 321];
const descent = [
  roll(start, upper),
  drop(upper, right),
  roll(right, middle, true),
  drop(middle, left),
  roll(left, latch, true),
];
const release = [roll(latch, finish)];

function position(path: typeof descent, time: number) {
  let elapsed = time;
  for (const part of path) {
    if (elapsed <= part.duration) {
      return part.at(elapsed);
    }
    elapsed -= part.duration;
  }
}

export function connectRun(section: HTMLElement) {
  const ball = section.querySelector<SVGGElement>("[data-ball]");
  const spin = section.querySelector<SVGGElement>("[data-spin]");
  const gate = section.querySelector<SVGGElement>("[data-gate]");
  const button = section.querySelector<HTMLButtonElement>(".playback");
  const caption = section.querySelector("#run-label");
  const status = section.querySelector('[role="status"]');
  if (!(ball && gate && spin && button && caption && status)) {
    return;
  }

  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let waiting = false;
  let frame = 0;
  const draw = ([x, y]: Point, angle: number) => {
    ball.setAttribute("transform", `translate(${x} ${y})`);
    spin.setAttribute(
      "transform",
      `rotate(${((x - start[0]) * 180) / (Math.PI * 18)})`
    );
    gate.setAttribute("transform", `rotate(${angle})`);
  };

  const settle = (opening: boolean) => {
    frame = 0;
    waiting = !opening;
    draw(opening ? finish : latch, opening ? 100 : 0);
    button.removeAttribute("aria-disabled");
    caption.textContent = opening ? "Run again" : "Lift the gate";
    status.textContent = opening
      ? "Run complete. Try another trigger."
      : "Checks finished. Review the results before approving.";
  };

  const play = (opening: boolean) => {
    cancelAnimationFrame(frame);
    const trigger = section.querySelector<HTMLInputElement>("input:checked");
    const path = opening ? release : descent;
    const began = performance.now();
    waiting = false;
    button.setAttribute("aria-disabled", "true");
    caption.textContent = opening ? "Gate opening…" : "Rolling…";
    status.textContent = opening
      ? "Approval given."
      : `${trigger?.dataset.message} Running checks…`;

    const tick = (now: number) => {
      const time = Math.max(0, now - began) / 1000;
      const point = reduced.matches ? undefined : position(path, time);
      if (point) {
        draw(point, opening ? 100 * Math.min(1, time / 0.22) : 0);
        frame = requestAnimationFrame(tick);
        return;
      }
      settle(opening);
    };
    tick(began);
  };
  button.addEventListener("click", () => {
    if (!frame) {
      play(waiting);
    }
  });
  section
    .querySelector("fieldset")
    ?.addEventListener("change", () => play(false));
  button.disabled = false;
}
