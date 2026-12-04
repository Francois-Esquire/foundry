import { useEffect, useState } from "react";
import type { ModuleGatewayClient, ThemeAppearance } from "../view/gateway";

export interface UseThemeOptions {
  readonly initial?: ThemeAppearance;
  readonly target?: HTMLElement | null;
}

export function useTheme(
  gateway: ModuleGatewayClient,
  options: UseThemeOptions = {}
): ThemeAppearance {
  const [appearance, setAppearance] = useState<ThemeAppearance>(
    options.initial ?? "light"
  );

  useEffect(() => {
    const target = options.target ?? document.documentElement;
    target.dataset.theme = appearance;
  }, [appearance, options.target]);

  useEffect(() => {
    const controller = new AbortController();
    const target = options.target ?? document.documentElement;

    async function subscribe(): Promise<void> {
      try {
        for await (const frame of gateway.watchTheme(controller.signal)) {
          if (controller.signal.aborted) {
            return;
          }
          if (frame.kind === "gateway-event") {
            const next = frame.event.effective;
            target.dataset.theme = next;
            setAppearance(next);
          } else if (frame.kind === "gateway-error") {
            return;
          }
        }
      } catch {
        // Ignore abort or transport teardown on unmount.
      }
    }

    subscribe();
    return () => {
      controller.abort();
    };
  }, [gateway, options.target]);

  return appearance;
}
