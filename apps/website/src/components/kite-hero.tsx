import { useEffect, useState } from "react";
import type { KiteController } from "../gpu/kite/kite";

type KiteStatus = "idle" | "ready" | "unsupported";

export function KiteHero() {
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  const [status, setStatus] = useState<KiteStatus>("idle");

  useEffect(() => {
    if (typeof navigator === "undefined" || !("gpu" in navigator)) {
      setStatus("unsupported");
      return;
    }
    if (!canvas) {
      return;
    }

    let cancelled = false;
    let controller: KiteController | undefined;

    import("../gpu/kite/kite")
      .then(({ startKite }) => {
        if (cancelled) {
          return;
        }
        controller = startKite(canvas, {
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
        });
      })
      .catch(() => {
        if (!cancelled) {
          setStatus("unsupported");
        }
      });

    return () => {
      cancelled = true;
      controller?.stop();
    };
  }, [canvas]);

  if (status === "unsupported") {
    return null;
  }

  return (
    <div className="kite-hero-layer" data-kite={status}>
      <canvas
        aria-hidden={status === "ready" ? undefined : true}
        className="kite-hero-canvas"
        ref={setCanvas}
      />
    </div>
  );
}
