import { createRoot, type Root } from "react-dom/client";
import { onTestFinished, vi } from "vitest";

function defineTemporaryProperty(
  target: object,
  key: PropertyKey,
  descriptor: PropertyDescriptor
): () => void {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, descriptor);
  return () => {
    if (previous) {
      Object.defineProperty(target, key, previous);
    } else {
      Reflect.deleteProperty(target, key);
    }
  };
}

export function setupViewerDom(): {
  container: HTMLDivElement;
  root: Root;
} {
  const restoreAct = defineTemporaryProperty(
    globalThis,
    "IS_REACT_ACT_ENVIRONMENT",
    {
      configurable: true,
      value: true,
      writable: true,
    }
  );
  const restoreFonts = defineTemporaryProperty(document, "fonts", {
    configurable: true,
    value: { load: vi.fn().mockResolvedValue([]) },
  });
  const restoreMatchMedia = defineTemporaryProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({
      addEventListener: vi.fn(),
      matches: false,
      removeEventListener: vi.fn(),
    })),
  });
  onTestFinished(() => {
    restoreMatchMedia();
    restoreFonts();
    restoreAct();
  });
  const container = document.createElement("div");
  document.body.append(container);
  return { container, root: createRoot(container) };
}
