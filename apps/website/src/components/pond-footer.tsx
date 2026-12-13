import { useEffect, useState } from "react";
import type { PondSettings } from "../gpu/pond/params";

type PondStatus = "idle" | "ready" | "unsupported";

export function PondFooter({
  waterMode = "Circular pond",
}: {
  waterMode?: PondSettings["waterMode"];
}) {
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  const [status, setStatus] = useState<PondStatus>("idle");

  useEffect(() => {
    if (typeof navigator === "undefined" || !("gpu" in navigator)) {
      setStatus("unsupported");
      return;
    }

    if (!canvas) {
      return;
    }

    let cancelled = false;
    let stopPond: (() => void) | undefined;

    import("../gpu/pond/pond")
      .then(({ startPond }) => {
        if (cancelled) {
          return;
        }
        stopPond = startPond(canvas, {
          onError: () => {
            if (!cancelled) {
              setStatus("unsupported");
            }
          },
          onReady: () => {
            if (!cancelled) {
              setStatus("ready");
            }
          },
          settings:
            waterMode === "Full canvas"
              ? {
                  ink: 1.3,
                  reflectionOpacity: 0.22,
                  reflectionSoftness: 0.8,
                  ripples: 0.24,
                  speed: 1.52,
                  steering: 1.85,
                  wakeStrength: 0.96,
                  waterMode,
                }
              : { waterMode },
        });
      })
      .catch(() => {
        if (!cancelled) {
          setStatus("unsupported");
        }
      });

    return () => {
      cancelled = true;
      stopPond?.();
    };
  }, [canvas, waterMode]);

  if (status === "unsupported") {
    if (waterMode === "Full canvas") {
      return null;
    }
    return <p>This sketch needs WebGPU, which is unavailable here.</p>;
  }

  return (
    <canvas
      aria-hidden={status === "ready" ? undefined : true}
      ref={setCanvas}
    />
  );
}
