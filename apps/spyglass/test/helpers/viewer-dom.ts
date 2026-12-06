import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";

export function setupViewerDom(): {
  container: HTMLDivElement;
  root: Root;
} {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    configurable: true,
    value: true,
    writable: true,
  });
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { load: vi.fn().mockResolvedValue([]) },
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({
      addEventListener: vi.fn(),
      matches: false,
      removeEventListener: vi.fn(),
    })),
  });
  const container = document.createElement("div");
  document.body.append(container);
  return { container, root: createRoot(container) };
}
