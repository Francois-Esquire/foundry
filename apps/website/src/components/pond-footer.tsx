import { useEffect, useState } from "react";

interface PondFooterProps {
  docsHref: string;
  repositoryHref: string;
}

type PondStatus = "idle" | "ready" | "unsupported";

export function PondFooter({ docsHref, repositoryHref }: PondFooterProps) {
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
  }, [canvas]);

  return (
    <footer className="site-footer" data-pond={status}>
      {status !== "unsupported" && (
        <canvas
          aria-hidden={status === "ready" ? undefined : true}
          className="pond-footer-canvas"
          ref={setCanvas}
        />
      )}
      <div className="site-footer-bar wrap">
        <a aria-label="Foundry home" className="wordmark" href="/">
          foundry<span>.sh</span>
        </a>
        <p>Local, open-source tools. MIT licensed.</p>
        <nav aria-label="Footer navigation">
          <a href="/marbles/">Marbles</a>
          <a href="/tools/">Tools</a>
          <a href="/research/">Research</a>
          <a href={docsHref}>Documentation</a>
          <a href={repositoryHref}>GitHub</a>
        </nav>
      </div>
    </footer>
  );
}
