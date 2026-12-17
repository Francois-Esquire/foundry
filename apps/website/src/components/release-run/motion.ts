type Point = readonly [number, number];

function roll(from: Point, to: Point, seconds: number, landing = false) {
  return {
    at(time: number): Point {
      const p = (time / seconds) ** 2;
      const bounce = landing
        ? 13 * Math.abs(Math.sin(27 * time)) * Math.exp(-9 * time)
        : 0;
      return [
        from[0] + (to[0] - from[0]) * p,
        from[1] + (to[1] - from[1]) * p - bounce,
      ];
    },
    seconds,
  };
}

function fall(from: Point, to: Point, seconds: number) {
  return {
    at(time: number): Point {
      const p = time / seconds;
      return [
        from[0] + (to[0] - from[0]) * p,
        from[1] + (to[1] - from[1]) * p * p,
      ];
    },
    seconds,
  };
}

const upper: Point = [449, 192];
const middle: Point = [189, 327];
const gate: Point = [388, 442];
const end: Point = [555, 464];

function route(x: number) {
  const landing: Point = [x, 139 + (x - 64) * (58 / 420)];
  const segments: ReturnType<typeof roll>[] = [];
  let elapsed = 0;
  function through(...parts: typeof segments) {
    for (const part of parts) {
      segments.push(part);
      elapsed += part.seconds;
    }
    return elapsed;
  }
  const trigger = through(
    fall([x, 31], landing, 0.31),
    roll(landing, upper, Math.sqrt((upper[0] - x) / 220), true)
  );
  const task = through(
    roll(upper, [484, 197], 0.29),
    fall([484, 197], [555, 275], 0.25),
    roll([555, 275], middle, 1.29, true)
  );
  const approval = through(
    roll(middle, [154, 332], 0.29),
    fall([154, 332], [82, 401], 0.25),
    roll([82, 401], gate, 1.17, true)
  );
  const approved = through(roll(gate, end, 0.88));

  return {
    at(time: number) {
      let remaining = time;
      for (const segment of segments) {
        if (remaining < segment.seconds) {
          return segment.at(remaining);
        }
        remaining -= segment.seconds;
      }
      return end;
    },
    stops: { approval, approved, declined: approval, ready: 0, task, trigger },
  };
}

type Stage = keyof ReturnType<typeof route>["stops"];

const controls = {
  approval: {
    label: "Approve",
    message: "Are the release notes ready?",
    next: "approved",
    phase: "approval",
  },
  approved: {
    label: "Run again",
    message: "Approved. The task is complete.",
    next: "trigger",
    phase: "approval",
  },
  declined: {
    label: "Run again",
    message: "The gate stays shut. The task is still open.",
    next: "trigger",
    phase: "approval",
  },
  ready: {
    label: "Drop a marble",
    message: "Choose a trigger above or drop the selected marble.",
    next: "trigger",
    phase: "trigger",
  },
  task: {
    label: "Request approval",
    message: "“Review the release notes” is on your task list.",
    next: "approval",
    phase: "task",
  },
  trigger: {
    label: "Create the task",
    next: "task",
    phase: "trigger",
  },
} as const;

function opening(seconds: number) {
  const t = Math.max(0, Math.min(1, seconds / 0.24));
  return t * t * (3 - 2 * t);
}

export function connectReview(section: HTMLElement) {
  const get = <T extends Element>(selector: string) => {
    const node = section.querySelector<T>(selector);
    if (!node) {
      throw new Error(`Missing review track element: ${selector}`);
    }
    return node;
  };
  const inlets = [
    ...section.querySelectorAll<HTMLAnchorElement>("[data-inlet]"),
  ];
  const phases = [
    ...section.querySelectorAll<HTMLButtonElement>("[data-phase]"),
  ];
  const pages = section.querySelectorAll<HTMLElement>("article");
  const glasses = section.querySelectorAll<SVGGElement>("[data-glass]");
  const wedges = section.querySelectorAll<SVGUseElement>("[data-catch]");
  const ball = get("[data-rolling]");
  const spin = get("[data-spin]");
  const latch = get("[data-latch]");
  const ticket = get("[data-ticket]");
  const check = get("[data-tick]");
  const handle = get<HTMLButtonElement>(".handle");
  const advance = get<HTMLButtonElement>("[data-advance]");
  const caption = get("[data-advance] span");
  const decline = get<HTMLButtonElement>("[data-decline]");
  const reset = get<HTMLButtonElement>("[data-reset]");
  const status = get('[role="status"]');
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let inlet = get<HTMLAnchorElement>("[data-inlet]");
  let path = route(Number(inlet.dataset.inlet));
  let stage: Stage = "ready";
  let time = 0;
  let frame = 0;

  function draw() {
    const [x, y] = path.at(time);
    const { trigger, task, approval } = path.stops;
    ball.setAttribute("transform", `translate(${x} ${y})`);
    spin.setAttribute(
      "transform",
      `rotate(${((x - Number(inlet.dataset.inlet)) * 180) / (Math.PI * 19)})`
    );
    for (const [i, wedge] of wedges.entries()) {
      const elapsed = time - (i === 0 ? trigger : task);
      const turn = opening(elapsed) - opening(elapsed - 0.6);
      wedge.setAttribute("transform", `rotate(${104 * turn})`);
    }
    latch.setAttribute("transform", `rotate(${99 * opening(time - approval)})`);
    const unfold = opening(time - task + 0.4);
    ticket.setAttribute(
      "transform",
      `rotate(${-3 * unfold}) scale(1 ${unfold})`
    );
    check.setAttribute("opacity", String(opening(time - approval - 0.56)));
  }

  function showPage() {
    const { phase } = controls[stage];
    const page = phase === "trigger" ? inlet.hash : `#release-${phase}`;
    for (const article of pages) {
      article.hidden = `#${article.id}` !== page;
    }
    for (const button of phases) {
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.phase === phase)
      );
    }
  }

  function settle() {
    frame = 0;
    advance.removeAttribute("aria-disabled");
    handle.hidden = stage !== "approval";
    decline.hidden = stage !== "approval";
    reset.hidden = stage === "ready";
    caption.textContent = controls[stage].label;
    status.textContent =
      stage === "trigger"
        ? (inlet.dataset.message ?? "")
        : controls[stage].message;
  }

  function go(next: Stage) {
    cancelAnimationFrame(frame);
    stage = next;
    showPage();
    const target = path.stops[stage];
    const began = performance.now();
    const from = Math.min(target, time);
    advance.setAttribute("aria-disabled", "true");
    handle.hidden = true;
    decline.hidden = true;
    caption.textContent = "Rolling…";
    status.textContent = "";
    function tick(now: number) {
      time = reduced.matches
        ? target
        : Math.min(target, from + Math.max(0, now - began) / 1000);
      draw();
      if (time < target) {
        frame = requestAnimationFrame(tick);
      } else {
        settle();
      }
    }
    tick(began);
  }

  function choose(source: HTMLAnchorElement, drop: boolean) {
    inlet = source;
    path = route(Number(inlet.dataset.inlet));
    time = 0;
    for (const [i, link] of inlets.entries()) {
      link.setAttribute("aria-current", String(link === inlet));
      glasses[i]?.setAttribute(
        "visibility",
        link === inlet ? "hidden" : "visible"
      );
    }
    go(drop ? "trigger" : "ready");
  }

  for (const link of inlets) {
    link.addEventListener("click", (event) => {
      event.preventDefault();
      choose(link, true);
    });
  }
  for (const button of phases) {
    button.addEventListener("click", () => {
      if (button.dataset.phase === "trigger") {
        choose(inlet, true);
      } else {
        go(button.dataset.phase === "task" ? "task" : "approval");
      }
    });
  }
  advance.addEventListener("click", () => {
    if (frame) {
      return;
    }
    const { next } = controls[stage];
    if (next === "trigger") {
      choose(inlet, true);
    } else {
      go(next);
    }
  });
  handle.addEventListener("click", () => {
    advance.focus({ preventScroll: true });
    go("approved");
  });
  decline.addEventListener("click", () => {
    advance.focus({ preventScroll: true });
    go("declined");
  });
  reset.addEventListener("click", () => {
    advance.focus({ preventScroll: true });
    choose(inlet, false);
  });
  get<HTMLElement>(".console").hidden = false;
  ball.removeAttribute("visibility");
  section.dataset.ready = "";
  choose(inlet, false);
}
