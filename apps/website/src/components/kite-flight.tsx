import { useEffect, useState } from "react";
import { createFlight } from "../gpu/kite/flight";

export function KiteFlight() {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const bank = root?.closest(".sky-art")?.querySelector("img");
    const button = root?.querySelector("button");
    if (!(root && bank && button)) {
      return;
    }
    const paths = root.querySelectorAll<SVGPathElement>("path[data-part]");
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const create = () =>
      createFlight(root.clientWidth, root.clientHeight, {
        x: bank.clientWidth,
        y: bank.clientHeight,
      });
    let flight = create();
    let visible = true;
    let last = 0;
    let frame = 0;
    let pointer: number | undefined;
    let moved = false;
    let startX = 0,
      startY = 0;

    const paint = (dt: number) => {
      const drawing = flight.draw(dt);
      for (const path of paths) {
        const part = path.dataset.part as Exclude<
          keyof typeof drawing,
          "center"
        >;
        path.setAttribute("d", drawing[part]);
      }
      button.style.transform = `translate(${drawing.center.x}px,${drawing.center.y}px) translate(-50%,-50%)`;
    };
    const update = (now: number) => {
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 0;
      last = now;
      flight.advance(dt, true);
      paint(dt);
      frame = requestAnimationFrame(update);
    };
    const refresh = () => {
      cancelAnimationFrame(frame);
      last = 0;
      if (!visible || document.hidden) {
        return;
      }
      if (motion.matches) {
        paint(0);
      } else {
        frame = requestAnimationFrame(update);
      }
    };
    const resize = new ResizeObserver(() => {
      flight = create();
      paint(0);
    });
    resize.observe(root);
    resize.observe(bank);
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      refresh();
    });
    observer.observe(root);
    function at(event: PointerEvent) {
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }
    const press = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0) {
        return;
      }
      pointer = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      moved = false;
      root.setPointerCapture(pointer);
      flight.grab(at(event), event.target !== button);
    };
    const drag = (event: PointerEvent) => {
      if (event.pointerId !== pointer) {
        return;
      }
      moved ||= Math.hypot(event.clientX - startX, event.clientY - startY) > 3;
      if (!moved) {
        return;
      }
      flight.pull(at(event));
      if (motion.matches) {
        flight.advance(0, false);
        paint(0);
      }
    };
    const tug = () => {
      if (motion.matches) {
        flight.shift();
        paint(0);
      } else {
        flight.tug();
      }
    };
    const release = (event: PointerEvent) => {
      if (pointer !== event.pointerId) {
        return;
      }
      pointer = undefined;
      flight.release();
      if (!moved && event.type === "pointerup") {
        tug();
      } else if (motion.matches) {
        flight.advance(0, false);
        paint(0);
      }
    };
    const click = (event: MouseEvent) => {
      if (event.detail === 0) {
        tug();
      }
    };
    const events = new AbortController();
    const options = { signal: events.signal };
    root.addEventListener("pointerdown", press, options);
    root.addEventListener("pointermove", drag, options);
    root.addEventListener("pointerup", release, options);
    root.addEventListener("pointercancel", release, options);
    root.addEventListener("lostpointercapture", release, options);
    button.addEventListener("click", click, options);
    document.addEventListener("visibilitychange", refresh, options);
    motion.addEventListener("change", refresh, options);
    paint(0);
    button.disabled = false;
    refresh();
    return () => {
      events.abort();
      cancelAnimationFrame(frame);
      observer.disconnect();
      resize.disconnect();
    };
  }, [root]);

  return (
    <div className="kite-flight" ref={setRoot}>
      <svg
        aria-hidden="true"
        fill="none"
        height="100%"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        width="100%"
      >
        <defs>
          <pattern
            height="3"
            id="sail-hatch"
            patternTransform="rotate(-44)"
            patternUnits="userSpaceOnUse"
            width="3"
          >
            <rect fill="#605d57" height="3" width="3" />
            <path d="M0 0V3" strokeWidth="1.6" />
          </pattern>
        </defs>
        <path data-part="string" opacity="0.83" />
        <path
          className="kite-line"
          data-part="string"
          stroke="transparent"
          strokeWidth="34"
        />
        <path data-part="ribbon" />
        <path data-part="bows" fill="currentColor" strokeWidth=".65" />
        <path data-part="sail" fill="var(--paper)" strokeWidth="1.65" />
        <path data-part="panels" fill="url(#sail-hatch)" />
        <path data-part="frame" strokeWidth=".9" />
      </svg>
      <button
        aria-label="Tug the kite string"
        className="sky-tug"
        disabled
        title="Drag the kite or pull its string"
        type="button"
      />
    </div>
  );
}
