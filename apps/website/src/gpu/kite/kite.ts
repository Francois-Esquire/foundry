import type { FrameLoopHandle, Gpu } from "vgpu";
import { clock, effect, frame, frameLoop, init, storage, surface } from "vgpu";
import {
  advanceCamera,
  cameraBasis,
  createCamera,
  resetCamera,
  rotateCamera,
} from "./camera";
import kiteShader from "./kite.wgsl";
import { DEFAULT_KITE_SETTINGS, type KiteSettings } from "./params";
import {
  advanceKiteSimulation,
  createKiteSimulation,
  FENCE_ANCHOR,
  tugKite,
} from "./simulation";

export interface KiteOptions {
  fixedView?: boolean;
  onCameraChange?: (yaw: number, pitch: number) => void;
  onError?: (error: unknown) => void;
  onReady?: () => void;
  settings?: Partial<KiteSettings>;
}

export interface KiteController {
  resetView: () => void;
  stop: () => void;
}

const KEY_ROTATION: Record<string, readonly [number, number]> = {
  ArrowDown: [0, -0.1],
  ArrowLeft: [-0.12, 0],
  ArrowRight: [0.12, 0],
  ArrowUp: [0, 0.1],
};

function parsePaperColor(hex: string): [number, number, number, number] {
  const channel = (start: number) =>
    Number.parseInt(hex.slice(start, start + 2), 16) / 255;
  return [channel(1), channel(3), channel(5), 1];
}

export function startKite(
  canvas: HTMLCanvasElement,
  options: KiteOptions = {}
): KiteController {
  const { fixedView = false } = options;
  const settings: KiteSettings = {
    ...DEFAULT_KITE_SETTINGS,
    ...options.settings,
  };
  const paper = parsePaperColor(settings.baseColor);
  const camera = createCamera(settings.yaw, settings.pitch, settings.fov);

  let disposed = false;
  let gpu: Gpu | undefined;
  let loop: FrameLoopHandle | undefined;
  let staticFrameId: number | undefined;
  let releaseListeners: (() => void) | undefined;
  let scheduleStatic: (() => void) | undefined;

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

  const resetView = () => {
    resetCamera(camera, settings.yaw, settings.pitch);
    options.onCameraChange?.(camera.targetYaw, camera.targetPitch);
    scheduleStatic?.();
  };

  const start = async () => {
    const device = await init();
    if (disposed) {
      device.dispose();
      return;
    }
    gpu = device;
    const canvasSurface = surface(device, canvas, { dpr: [1, 1.5] });
    let aspect =
      canvasSurface.size[0] / Math.max(1, canvasSurface.size[1]) || 16 / 9;

    const simulation = createKiteSimulation();
    const nodeBuffer = storage(device, simulation.data.byteLength, "read");
    nodeBuffer.write(simulation.data);
    const time = clock(device);

    let scrollTilt = 0;
    let targetScrollTilt = 0;

    const updateScrollTilt = () => {
      const rect = canvas.getBoundingClientRect();
      const scrollable = Math.max(1, rect.height - window.innerHeight);
      const progress = Math.max(0, Math.min(1, -rect.top / scrollable));
      // Subtle downward fisheye tilt as you scroll from sky (Fold 1) to ground (Fold 3).
      targetScrollTilt = -progress * 0.16;
    };
    if (!fixedView) {
      updateScrollTilt();
    }

    const buildParams = () => {
      const basis = cameraBasis({
        ...camera,
        pitch: Math.max(0.15, Math.min(1.38, camera.pitch + scrollTilt)),
      });
      const { kite } = simulation;
      return {
        anchor: [FENCE_ANCHOR.x, FENCE_ANCHOR.y, FENCE_ANCHOR.z, 0],
        aspect,
        camForward: [basis.forward.x, basis.forward.y, basis.forward.z, 0],
        camRight: [basis.right.x, basis.right.y, basis.right.z, 0],
        camUp: [basis.up.x, basis.up.y, basis.up.z, 0],
        cloudOpacity: settings.cloudOpacity,
        fixedView: fixedView ? 1 : 0,
        fov: camera.fov,
        ink: settings.ink,
        kiteAxes: [kite.yaw, kite.pitch, kite.bank, 0],
        kitePos: [kite.pos.x, kite.pos.y, kite.pos.z, 0],
        paper,
        time: simulation.time,
        wind: settings.wind,
      };
    };

    const painting = effect(device, kiteShader, {
      set: {
        nodes: nodeBuffer,
        params: buildParams(),
      },
    });

    const syncUniforms = () => {
      nodeBuffer.write(simulation.data);
      painting.set({ params: buildParams() });
    };

    const renderStaticFrame = () => {
      if (disposed || loop || staticFrameId !== undefined) {
        return;
      }
      staticFrameId = requestAnimationFrame(() => {
        staticFrameId = undefined;
        if (disposed || loop) {
          return;
        }
        camera.yaw = camera.targetYaw;
        camera.pitch = camera.targetPitch;
        syncUniforms();
        frame(device, (currentFrame) => {
          currentFrame.pass(canvasSurface, painting);
        });
      });
    };
    scheduleStatic = renderStaticFrame;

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
        const dt = time.deltaTime;
        if (fixedView) {
          simulation.time += Math.min(dt, 0.1);
          painting.set({ params: { time: simulation.time } });
          currentFrame.pass(canvasSurface, painting);
          return;
        }
        advanceCamera(camera, dt);
        scrollTilt +=
          (targetScrollTilt - scrollTilt) *
          (1 - Math.exp(-Math.min(dt, 0.1) * 10));
        advanceKiteSimulation(simulation, dt, settings);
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
        canvasSurface.size[0] / Math.max(1, canvasSurface.size[1]) || 16 / 9;
      painting.set({ params: { aspect } });
      if (!loop && inView && pageVisible) {
        renderStaticFrame();
      }
    });

    // Pointer drag rotates the fisheye camera; a quick tap tugs the kite string.
    let activePointerId: number | undefined;
    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastY = 0;
    let dragged = false;

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || !event.isPrimary) {
        return;
      }
      activePointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      lastX = event.clientX;
      lastY = event.clientY;
      dragged = false;
      canvas.setPointerCapture(event.pointerId);
    };

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerId !== activePointerId) {
        return;
      }
      const dx = event.clientX - lastX;
      const dy = event.clientY - lastY;
      lastX = event.clientX;
      lastY = event.clientY;

      if (
        !dragged &&
        Math.hypot(event.clientX - startX, event.clientY - startY) > 4
      ) {
        dragged = true;
      }
      if (!dragged) {
        return;
      }
      const scale = 0.0042;
      rotateCamera(camera, -dx * scale, dy * scale);
      options.onCameraChange?.(camera.targetYaw, camera.targetPitch);
      if (reducedMotion) {
        renderStaticFrame();
      }
    };

    const onPointerUp = (event: PointerEvent) => {
      if (event.pointerId !== activePointerId) {
        return;
      }
      activePointerId = undefined;
      if (canvas.hasPointerCapture(event.pointerId)) {
        canvas.releasePointerCapture(event.pointerId);
      }
      if (!(dragged || reducedMotion)) {
        tugKite(simulation, 1);
      }
    };

    const onDoubleClick = () => {
      resetView();
    };

    const handleDirectionalKey = (event: KeyboardEvent) => {
      const delta = KEY_ROTATION[event.key];
      if (!delta) {
        return false;
      }
      event.preventDefault();
      rotateCamera(camera, delta[0], delta[1]);
      options.onCameraChange?.(camera.targetYaw, camera.targetPitch);
      if (reducedMotion) {
        renderStaticFrame();
      }
      return true;
    };

    const onKeyDown = (event: KeyboardEvent) => {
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
      if (event.key === "r" || event.key === "R") {
        event.preventDefault();
        resetView();
        return;
      }
      if (handleDirectionalKey(event)) {
        return;
      }
      if (event.code === "Space" && !reducedMotion) {
        event.preventDefault();
        tugKite(simulation, 1);
      }
    };

    const onMotionChange = (event: MediaQueryListEvent) => {
      reducedMotion = event.matches;
      updatePlayback();
    };

    const onScroll = () => {
      updateScrollTilt();
      if (reducedMotion) {
        scrollTilt = targetScrollTilt;
        renderStaticFrame();
      }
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

    if (!fixedView) {
      canvas.tabIndex = 0;
      canvas.setAttribute(
        "aria-label",
        "Interactive sky and kite scene. Drag to rotate the camera, click to tug the kite string, or press R to reset the view."
      );
      canvas.addEventListener("pointerdown", onPointerDown);
      canvas.addEventListener("pointermove", onPointerMove);
      canvas.addEventListener("pointerup", onPointerUp);
      canvas.addEventListener("pointercancel", onPointerUp);
      canvas.addEventListener("dblclick", onDoubleClick);
      canvas.addEventListener("keydown", onKeyDown);
      window.addEventListener("scroll", onScroll, { passive: true });
    }
    motionQuery.addEventListener("change", onMotionChange);
    document.addEventListener("visibilitychange", onVisibilityChange);

    releaseListeners = () => {
      observer.disconnect();
      unsubscribeResize();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("dblclick", onDoubleClick);
      canvas.removeEventListener("keydown", onKeyDown);
      motionQuery.removeEventListener("change", onMotionChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("scroll", onScroll);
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

  return { resetView, stop };
}
