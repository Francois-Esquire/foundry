import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";

type Listener = (value: unknown) => void;

export function createFakeIslandsFactory() {
  const make = () => {
    const listeners = new Map<string, Set<Listener>>();
    return {
      dispose: vi.fn(),
      emit: (event: string, value: unknown) => {
        for (const listener of listeners.get(event) ?? []) {
          listener(value);
        }
      },
      fit: vi.fn(),
      frame: vi.fn(),
      heightAt: vi.fn(() => 0),
      on: vi.fn((event: string, listener: Listener) => {
        const set = listeners.get(event) ?? new Set<Listener>();
        set.add(listener);
        listeners.set(event, set);
        return () => set.delete(listener);
      }),
      pixelsPerUnit: vi.fn(() => 2),
      project: vi.fn(() => ({ visible: true, x: 0, y: 0 })),
      select: vi.fn(),
      setChart: vi.fn(),
      setControls: vi.fn(),
      setSettings: vi.fn(),
      setView: vi.fn(),
      view: {
        distance: 1000,
        pitch: 1,
        target: [0, 0, 0] as [number, number, number],
        yaw: 0,
      },
    };
  };
  const instances: ReturnType<typeof make>[] = [];
  return {
    create: () => {
      const opened = make();
      instances.push(opened);
      return opened;
    },
    instances,
    latest: () => {
      const opened = instances.at(-1);
      if (!opened) {
        throw new Error("The map opened no Islands");
      }
      return opened;
    },
  };
}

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
