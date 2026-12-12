import type { FrameLoopHandle, Gpu } from "vgpu";
import { clock, effect, frame, frameLoop, init, storage, surface } from "vgpu";
import { boundaryUniforms, WATER_OFFSET } from "./bounds";
import { createFloatState } from "./buoyancy";
import { setDestination } from "./motion";
import { paintingUniforms } from "./palette";
import { DEFAULT_POND_SETTINGS, type PondSettings } from "./params";
import pondShader from "./pond.wgsl";
import { disturbRipples, rippleData, rippleGrid } from "./ripples";
import {
  advanceSimulation,
  chooseDestination,
  configureSimulation,
  createSimulation,
} from "./simulation";

export interface PondOptions {
  onError?: (error: unknown) => void;
  onReady?: () => void;
  settings?: Partial<PondSettings>;
}

const KEY_DIRECTIONS: Record<string, readonly [number, number]> = {
  ArrowDown: [0, 1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
};

export function startPond(
  canvas: HTMLCanvasElement,
  options: PondOptions = {}
): () => void {
  const settings: PondSettings = {
    ...DEFAULT_POND_SETTINGS,
    ...options.settings,
  };
  let disposed = false;
  let gpu: Gpu | undefined;
  let loop: FrameLoopHandle | undefined;
  let staticFrameId: number | undefined;
  let releaseListeners: (() => void) | undefined;

  const stopLoop = () => {
    loop?.stop();
    loop = undefined;
    if (staticFrameId !== undefined) {
      cancelAnimationFrame(staticFrameId);
      staticFrameId = undefined;
    }
  };

  const stop = () => {
    disposed = true;
    stopLoop();
    releaseListeners?.();
    releaseListeners = undefined;
    gpu?.dispose();
    gpu = undefined;
  };

  const start = async () => {
    const device = await init();
    // Strict Mode can unmount while init is pending. A stale start must never
    // configure this canvas: disposing it would unconfigure the replacement.
    if (disposed) {
      device.dispose();
      return;
    }
    gpu = device;
    const canvasSurface = surface(device, canvas, { dpr: [1, 1.5] });
    let aspect =
      canvasSurface.size[0] / Math.max(1, canvasSurface.size[1]) || 1.5;
    const simulation = createSimulation(settings, aspect);
    const park = simulation.bounds.fullCanvas;
    let lastTrail = -100;
    const { boat, floating, ripples } = simulation;
    const rippleBuffer = storage(device, ripples.data.byteLength, "read");
    rippleBuffer.write(rippleData(ripples));
    const time = clock(device);
    const painting = effect(device, pondShader, {
      set: {
        params: {
          aspect,
          boat: [boat.x, boat.z, boat.heading, 0],
          destination: [boat.targetX, boat.targetZ],
          floating: [floating.height, floating.pitch, floating.roll, 0],
          grid: rippleGrid(ripples),
          height: simulation.bounds.height,
          ink: settings.ink,
          ripples: settings.ripples,
          sailing: [boat.sailAngle, boat.speed, boat.sailSpeed, boat.sailFill],
          time: 0,
          ...paintingUniforms(settings),
          ...boundaryUniforms(simulation.bounds, settings.debugBounds),
        },
        rippleField: rippleBuffer,
      },
    });

    const syncUniforms = () => {
      rippleBuffer.write(rippleData(ripples));
      painting.set({
        params: {
          aspect,
          boat: [boat.x, boat.z, boat.heading, boat.heel],
          destination: [boat.targetX, boat.targetZ],
          floating: [floating.height, floating.pitch, floating.roll, 0],
          grid: rippleGrid(ripples),
          height: simulation.bounds.height,
          ink: settings.ink,
          ripples: settings.ripples,
          sailing: [boat.sailAngle, boat.speed, boat.sailSpeed, boat.sailFill],
          time: simulation.time,
          ...paintingUniforms(settings),
          ...boundaryUniforms(simulation.bounds, settings.debugBounds),
        },
      });
    };

    const renderStaticFrame = () => {
      if (disposed || loop) {
        return;
      }
      if (staticFrameId !== undefined) {
        return;
      }
      staticFrameId = requestAnimationFrame(() => {
        staticFrameId = undefined;
        if (disposed || loop) {
          return;
        }
        syncUniforms();
        frame(device, (currentFrame) => {
          currentFrame.pass(canvasSurface, painting);
        });
      });
    };

    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    let reducedMotion = motionQuery.matches;
    let inView = true;
    let pageVisible = document.visibilityState !== "hidden";

    const startLoop = () => {
      if (loop) {
        return;
      }
      if (staticFrameId !== undefined) {
        cancelAnimationFrame(staticFrameId);
        staticFrameId = undefined;
      }
      loop = frameLoop(device, (currentFrame) => {
        configureSimulation(simulation, settings, aspect);
        advanceSimulation(simulation, time.deltaTime, settings);
        syncUniforms();
        currentFrame.pass(canvasSurface, painting);
      });
    };

    const updatePlayback = () => {
      if (disposed) {
        return;
      }
      if (inView && pageVisible && !reducedMotion) {
        startLoop();
        return;
      }
      loop?.stop();
      loop = undefined;
      if (inView && pageVisible && reducedMotion) {
        renderStaticFrame();
      }
    };

    const unsubscribeResize = canvasSurface.onResize(() => {
      aspect =
        canvasSurface.size[0] / Math.max(1, canvasSurface.size[1]) || 1.5;
      configureSimulation(simulation, settings, aspect);
      painting.set({ params: { aspect, height: simulation.bounds.height } });
      if (!loop && inView && pageVisible) {
        renderStaticFrame();
      }
    });

    const choose = (x: number, z: number) => {
      configureSimulation(simulation, settings, aspect);
      if (!reducedMotion) {
        lastTrail = simulation.time;
        chooseDestination(simulation, x, z);
        return;
      }
      setDestination(boat, x, z, simulation.bounds);
      ripples.initialized = false;
      boat.x = boat.targetX;
      boat.z = boat.targetZ;
      boat.speed = 0;
      boat.turnRate = 0;
      boat.arrived = true;
      Object.assign(
        floating,
        createFloatState(simulation.sample(boat.x, boat.z).height)
      );
      renderStaticFrame();
    };

    const pointOnWater = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return;
      }
      const u = (event.clientX - rect.left) / rect.width;
      const v = (event.clientY - rect.top) / rect.height;
      if (
        park &&
        (u < 0 || u > 1 || v < 0.17 + 0.11 * (2 * u - 1) ** 4 || v > 1)
      ) {
        return;
      }
      const { height, projection, elevation } = simulation.bounds;
      const x = (u - 0.5) * height * aspect;
      const flatZ = ((v - 0.5) * height - WATER_OFFSET) / projection;
      let z = flatZ;
      // Invert the same displaced orthographic surface used by the shader.
      for (let i = 0; i < 5; i += 1) {
        const water = simulation.sample(x, z);
        z -=
          (projection * (z - flatZ) - elevation * water.height) /
          Math.max(0.2, projection - elevation * water.slopeZ);
      }
      return { x, z };
    };

    const onPointer = (event: PointerEvent) => {
      if (event.button !== 0 || !event.isPrimary) {
        return;
      }
      const point = pointOnWater(event);
      if (point) {
        choose(point.x, point.z);
      }
    };

    const trail = (x: number, z: number, dragging: boolean) => {
      // Steer on every drag event. A finger skimming the surface displaces
      // less water than a tap, regardless of the device's pointer frequency.
      if (dragging) {
        setDestination(boat, x, z, simulation.bounds);
      }
      if (simulation.time - lastTrail >= 0.085) {
        lastTrail = simulation.time;
        disturbRipples(ripples, x, z, dragging ? 0.38 : 0.24);
      }
    };

    const onTrail = (event: PointerEvent) => {
      if (!event.isPrimary || event.buttons > 1) {
        return;
      }
      const dragging = event.buttons === 1;
      if (reducedMotion && !dragging) {
        return;
      }
      const point = pointOnWater(event);
      if (!point) {
        return;
      }
      if (reducedMotion) {
        choose(point.x, point.z);
      } else {
        trail(point.x, point.z, dragging);
      }
    };

    const onKey = (event: KeyboardEvent) => {
      if (
        event.target !== canvas ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      if (event.key === "Escape") {
        canvas.blur();
        return;
      }
      const direction = KEY_DIRECTIONS[event.key];
      if (direction) {
        event.preventDefault();
        choose(boat.x + direction[0] * 1.5, boat.z + direction[1] * 1.5);
      } else if (event.code === "Space") {
        event.preventDefault();
        boat.arrived = true;
      }
    };

    const onMotionChange = (event: MediaQueryListEvent) => {
      reducedMotion = event.matches;
      updatePlayback();
    };

    const onVisibilityChange = () => {
      pageVisible = document.visibilityState !== "hidden";
      updatePlayback();
    };

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (!entry) {
          return;
        }
        inView = entry.isIntersecting;
        updatePlayback();
      },
      { rootMargin: "120px 0px" }
    );
    observer.observe(canvas);

    canvas.tabIndex = 0;
    canvas.setAttribute(
      "aria-label",
      park
        ? "Toy sailboat on the pond. Click, tap or drag to steer. Use the arrow keys to sail, Space to stop, or Escape to leave."
        : "Interactive sailboat pond. Click or tap the water to sail, or focus and use arrow keys. Press Space to stop or Escape to exit."
    );
    canvas.addEventListener("pointerdown", onPointer);
    if (park) {
      canvas.addEventListener("pointermove", onTrail);
    }
    canvas.addEventListener("keydown", onKey);
    motionQuery.addEventListener("change", onMotionChange);
    document.addEventListener("visibilitychange", onVisibilityChange);

    releaseListeners = () => {
      observer.disconnect();
      unsubscribeResize();
      canvas.removeEventListener("pointerdown", onPointer);
      canvas.removeEventListener("pointermove", onTrail);
      canvas.removeEventListener("keydown", onKey);
      motionQuery.removeEventListener("change", onMotionChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      canvas.removeAttribute("tabindex");
      canvas.removeAttribute("aria-label");
    };

    options.onReady?.();
    updatePlayback();
  };

  start().catch((error: unknown) => {
    if (disposed) {
      return;
    }
    stop();
    options.onError?.(error);
  });

  return stop;
}
