import { useEffect, useState } from "react";
import { createFlight } from "../gpu/kite/flight";

export function KiteFlight() {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const bank = root?.closest(".sky-art")?.querySelector("img");
    const sky = root?.closest<HTMLElement>(".sky");
    const button = root?.querySelector("button");
    if (!(root && bank && button && sky)) {
      return;
    }
    const paths = root.querySelectorAll<SVGPathElement>("path[data-part]");
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    let flight: ReturnType<typeof createFlight> | undefined;
    let visible = true;
    let last = 0;
    let frame = 0;
    let pointer: number | undefined;
    let moved = false;
    let startX = 0,
      startY = 0;

    const paint = (dt: number) => {
      if (!flight) {
        return;
      }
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
      if (!flight) {
        return;
      }
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 0;
      last = now;
      flight.advance(dt, true);
      paint(dt);
      frame = requestAnimationFrame(update);
    };
    const refresh = () => {
      cancelAnimationFrame(frame);
      last = 0;
      if (!(flight && visible) || document.hidden) {
        return;
      }
      if (motion.matches && pointer === undefined) {
        flight.hover();
      }
      button.title = motion.matches
        ? "Drag the kite or pull its string"
        : "Move near the string to catch it, or drag to pull";
      paint(0);
      if (!motion.matches) {
        frame = requestAnimationFrame(update);
      }
    };
    const cancelGrip = () => {
      const id = pointer;
      pointer = undefined;
      moved = false;
      if (id !== undefined && root.hasPointerCapture(id)) {
        root.releasePointerCapture(id);
      }
    };
    const resize = new ResizeObserver(() => {
      cancelGrip();
      const width = root.clientWidth;
      const height = root.clientHeight;
      // Enabling the control switches the bank from fallback to live sizing.
      button.disabled = !(width && height);
      flight = button.disabled
        ? undefined
        : createFlight(width, height, {
            x: bank.clientWidth,
            y: bank.clientHeight,
          });
      refresh();
    });
    resize.observe(root);
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      refresh();
    });
    observer.observe(root);
    const at = (event: PointerEvent) => {
      const rect = root.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    const hover = (event?: PointerEvent) => {
      if (
        motion.matches ||
        pointer !== undefined ||
        event?.pointerType === "touch"
      ) {
        return;
      }
      flight?.hover(event && !event.buttons ? at(event) : undefined);
    };
    const leave = () => hover();
    const press = (event: PointerEvent) => {
      if (!(flight && event.isPrimary) || event.button !== 0) {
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
      if (!flight || event.pointerId !== pointer) {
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
      if (!flight) {
        return;
      }
      if (motion.matches) {
        flight.shift();
        paint(0);
      } else {
        flight.tug();
      }
    };
    const release = (event: PointerEvent) => {
      if (!flight || pointer !== event.pointerId) {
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
    sky.addEventListener("pointermove", hover, options);
    sky.addEventListener("pointerleave", leave, options);
    window.addEventListener("blur", leave, options);
    window.addEventListener("scroll", leave, options);
    root.addEventListener("pointerdown", press, options);
    root.addEventListener("pointermove", drag, options);
    root.addEventListener("pointerup", release, options);
    root.addEventListener("pointercancel", release, options);
    root.addEventListener("lostpointercapture", release, options);
    button.addEventListener("click", click, options);
    document.addEventListener("visibilitychange", refresh, options);
    motion.addEventListener("change", refresh, options);
    return () => {
      events.abort();
      cancelGrip();
      button.disabled = true;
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
        <path data-part="string" opacity="0.82" strokeWidth="0.9" />
        <path
          className="kite-line"
          data-part="string"
          stroke="transparent"
          strokeWidth="34"
        />
        <path data-part="ribbon" />
        <path data-part="bows" fill="currentColor" strokeWidth=".65" />
        <path data-part="sail" fill="var(--paper)" strokeWidth="1.4" />
        <path
          data-part="panels"
          fill="currentColor"
          opacity="0.085"
          stroke="none"
        />
        <path data-part="frame" strokeWidth="1" />
      </svg>
      <button
        aria-label="Tug the kite string"
        className="sky-tug"
        disabled
        type="button"
      />
    </div>
  );
}
