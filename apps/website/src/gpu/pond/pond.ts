import type { FrameLoopHandle, Gpu } from "vgpu";
import { clock, effect, frame, frameLoop, init, storage, surface } from "vgpu";
import {
  boundaryUniforms,
  viewHeight,
  WATER_OFFSET,
  WATER_PROJECTION,
} from "./bounds";
import { paintingUniforms } from "./palette";
import { DEFAULT_POND_SETTINGS, type PondSettings } from "./params";
import pondShader from "./pond.wgsl";
import { rippleData, rippleGrid } from "./ripples";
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
    const { boat, floating, ripples } = simulation;
    const rippleBuffer = storage(device, ripples.data.byteLength, "read");
    rippleBuffer.write(rippleData(ripples));
    const time = clock(device);
    const painting = effect(device, pondShader, {
      set: {
        params: {
          aspect,
          boat: [boat.x, boat.z, boat.heading, 0],
          destination: [boat.x, boat.z, -100, 0],
          floating: [floating.height, floating.pitch, floating.roll, 0],
          grid: rippleGrid(ripples),
          height: viewHeight(aspect),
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
          destination: [boat.targetX, boat.targetZ, 0, boat.arrived ? 0 : 1],
          floating: [floating.height, floating.pitch, floating.roll, 0],
          grid: rippleGrid(ripples),
          height: viewHeight(aspect),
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
      painting.set({ params: { aspect, height: viewHeight(aspect) } });
      if (!loop && inView && pageVisible) {
        renderStaticFrame();
      }
    });

    const choose = (x: number, z: number) => {
      if (reducedMotion) {
        return;
      }
      configureSimulation(simulation, settings, aspect);
      chooseDestination(simulation, x, z);
    };

    const onPointer = (event: PointerEvent) => {
      if (event.button !== 0 || !event.isPrimary) {
        return;
      }
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return;
      }
      aspect = rect.width / rect.height;
      const height = viewHeight(aspect);
      const x =
        ((event.clientX - rect.left) / rect.width - 0.5) * height * aspect;
      const flatZ =
        (((event.clientY - rect.top) / rect.height - 0.5) * height -
          WATER_OFFSET) /
        WATER_PROJECTION;
      let z = flatZ;
      // Invert the same displaced orthographic surface used by the shader.
      for (let i = 0; i < 5; i += 1) {
        const water = simulation.sample(x, z);
        z -=
          (WATER_PROJECTION * (z - flatZ) - 0.8 * water.height) /
          Math.max(0.2, WATER_PROJECTION - 0.8 * water.slopeZ);
      }
      choose(x, z);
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
      "Interactive sailboat pond. Click or tap the water to sail, or focus and use arrow keys. Press Space to stop or Escape to exit."
    );
    canvas.addEventListener("pointerdown", onPointer);
    canvas.addEventListener("keydown", onKey);
    motionQuery.addEventListener("change", onMotionChange);
    document.addEventListener("visibilitychange", onVisibilityChange);

    releaseListeners = () => {
      observer.disconnect();
      unsubscribeResize();
      canvas.removeEventListener("pointerdown", onPointer);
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
    const report = !disposed;
    stop();
    if (report) {
      options.onError?.(error);
    }
  });

  return stop;
}
