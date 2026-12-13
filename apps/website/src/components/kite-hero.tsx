import { useEffect, useState } from "react";
import type { KiteController } from "../gpu/kite/kite";
import { KiteFlight } from "./kite-flight";

type KiteStatus = "idle" | "ready" | "unsupported";

export function KiteHero({ fixedView = false }: { fixedView?: boolean }) {
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  const [reduced, setReduced] = useState(false);
  const [status, setStatus] = useState<KiteStatus>("idle");

  useEffect(() => {
    if (!fixedView) {
      return;
    }
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduced(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, [fixedView]);

  useEffect(() => {
    if (reduced) {
      return;
    }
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
          fixedView,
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
  }, [canvas, fixedView, reduced]);

  if (fixedView) {
    return (
      <>
        {!reduced && status !== "unsupported" && (
          <canvas
            className="cloud-layer"
            ref={setCanvas}
            style={{ opacity: status === "ready" ? 1 : 0 }}
          />
        )}
        <KiteFlight />
      </>
    );
  }

  if (status === "unsupported") {
    return <p>This sketch needs WebGPU, which is unavailable here.</p>;
  }

  return (
    <canvas
      aria-hidden={status === "ready" ? undefined : true}
      ref={setCanvas}
    />
  );
}
