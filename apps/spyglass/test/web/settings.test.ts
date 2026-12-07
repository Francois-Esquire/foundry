// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultValues,
  layoutProblems,
} from "../../src/web/islands/lab/params";
import {
  cameraAngleAt,
  cameraAngles,
  defaultChartSettings,
  readerLayout,
  readerParams,
} from "../../src/web/settings/chart-settings";
import {
  defaultSceneComposition,
  detailToggles,
  sceneLayerParams,
  sceneLayout,
} from "../../src/web/settings/scene-composition";
import DeveloperFrameRate from "../../src/web/ui/developer-frame-rate";
import {
  DeveloperSettingsSection,
  renderStatusText,
} from "../../src/web/ui/developer-settings";
import { DeveloperStats } from "../../src/web/ui/developer-tools";
import { SettingsRange } from "../../src/web/ui/settings-controls";
import { createSpyglassState } from "../../src/web/ui/spyglass-state";
import { useSpyglassState } from "../../src/web/ui/use-spyglass-state";
import type { MapHandle, RenderStatus } from "../../src/web/view/map-contract";
import { loadSpyglass } from "../helpers/reference-spyglass";

describe("chart settings", () => {
  it("splits the chart's settings into a reader's and a developer's", () => {
    const reader = Object.keys(readerParams);
    expect(reader).not.toContain("composition");
    expect([...reader, "composition"].sort()).toEqual(
      Object.keys(defaultChartSettings).sort()
    );
    expect(defaultChartSettings.waves).toBe(true);
    expect(defaultChartSettings.elevation).toBe(cameraAngles.chart.elevation);
    expect(defaultChartSettings.composition).toEqual(
      defaultValues(sceneLayerParams)
    );
  });

  it("lays every setting out once, in a titled section", () => {
    expect(layoutProblems(readerParams, readerLayout)).toEqual([]);
    expect(layoutProblems(sceneLayerParams, sceneLayout)).toEqual([]);
  });

  it("starts with every detail toggle's layers hidden, and the chart frame shown", () => {
    for (const { layers } of detailToggles) {
      for (const layer of layers) {
        expect(defaultSceneComposition[layer]).toBe(false);
      }
    }
    expect(defaultSceneComposition["chart-frame"]).toBe(true);
  });

  it("names the camera angles by elevation, to the whole degree", () => {
    expect(cameraAngles["top-down"].elevation).toBe(90);
    expect(cameraAngles.isometric.elevation).toBe(55);
    expect(Math.round(cameraAngles.chart.elevation)).toBe(50);
    expect(cameraAngleAt(cameraAngles.chart.elevation)).toBe("chart");
    expect(cameraAngleAt(50)).toBe("chart");
    expect(cameraAngleAt(90)).toBe("top-down");
    expect(cameraAngleAt(55.2)).toBe("isometric");
    expect(cameraAngleAt(70)).toBeUndefined();
  });
});

describe("settings controls", () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });
  async function input(value: number) {
    const control = container.querySelector("input");
    if (!control) {
      throw new Error("Missing range");
    }
    await act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set?.call(control, String(value));
      control.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return control;
  }

  it("previews expensive layout changes during drag and commits once on release", async () => {
    const change = vi.fn();
    await act(() =>
      root.render(
        createElement(SettingsRange, {
          commitOnRelease: true,
          label: "Spacing",
          max: 100,
          min: 0,
          name: "spacing",
          onChange: change,
          step: 1,
          value: 10,
        })
      )
    );
    await input(20);
    const control = await input(30);
    expect(container.querySelector("output")?.textContent).toBe("30");
    expect(change).not.toHaveBeenCalled();
    await act(() =>
      control.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
    );
    expect(change).toHaveBeenCalledExactlyOnceWith("spacing", 30);
    await act(() =>
      control.dispatchEvent(new FocusEvent("focusout", { bubbles: true }))
    );
    expect(change).toHaveBeenCalledOnce();
  });

  it("cancels an unfinished layout drag and commits keyboard changes", async () => {
    const change = vi.fn();
    await act(() =>
      root.render(
        createElement(SettingsRange, {
          commitOnRelease: true,
          label: "Spacing",
          max: 100,
          min: 0,
          name: "spacing",
          onChange: change,
          step: 1,
          value: 10,
        })
      )
    );
    const control = await input(40);
    await act(() =>
      control.dispatchEvent(
        new PointerEvent("pointercancel", { bubbles: true })
      )
    );
    expect(control.value).toBe("10");
    expect(change).not.toHaveBeenCalled();
    await input(11);
    await act(() =>
      control.dispatchEvent(
        new KeyboardEvent("keyup", { bubbles: true, key: "ArrowRight" })
      )
    );
    expect(change).toHaveBeenCalledExactlyOnceWith("spacing", 11);
  });

  it("publishes live color controls immediately and follows external resets", async () => {
    const change = vi.fn();
    const props = {
      label: "Exposure",
      max: 3,
      min: 0,
      name: "exposure",
      onChange: change,
      step: 0.05,
      value: 1,
    };
    await act(() => root.render(createElement(SettingsRange, props)));
    const control = await input(1.5);
    expect(change).toHaveBeenCalledExactlyOnceWith("exposure", 1.5);
    await act(() =>
      root.render(createElement(SettingsRange, { ...props, value: 0.5 }))
    );
    expect(control.value).toBe("0.5");
    expect(container.querySelector("output")?.textContent).toBe("0.50");
  });
});

describe("developer settings", () => {
  it("polls the renderer's status and composition, and publishes a changed failure", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let status: RenderStatus = {
      adapted: false,
      backend: "webgpu",
      failure: null,
      frameMs: 3.2,
      globalIlluminationAvailable: false,
      postProcessing: true,
      quality: "high",
    };
    const getRenderStatus = vi.fn(() => status);
    const describeMap = vi.fn(() => []);
    const scene: { current: MapHandle | null } = {
      current: {
        describe: describeMap,
        focus: vi.fn(),
        getRenderStatus,
        zoom: vi.fn(),
      },
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(() =>
        root.render(createElement(DeveloperSettingsSection, { scene }))
      );
      expect(getRenderStatus).toHaveBeenCalled();
      expect(describeMap).toHaveBeenCalled();
      expect(container.textContent).toContain("WebGPU");
      expect(container.textContent).toContain("3.2 ms per frame on the GPU");
      status = { ...status, failure: "The GPU connection was lost." };
      await act(() => vi.advanceTimersByTime(150));
      expect(container.textContent).toContain("The GPU connection was lost.");
    } finally {
      await act(() => root.unmount());
      container.remove();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("says when the map has given no status, and when the device has no GPU timings", () => {
    expect(renderStatusText(null)).toBe("Waiting for the map…");
    expect(
      renderStatusText({
        adapted: false,
        backend: "webgpu",
        failure: null,
        frameMs: null,
        globalIlluminationAvailable: false,
        postProcessing: true,
        quality: "high",
      })
    ).toBe("WebGPU · no GPU timings");
  });
});

describe("developer tools", () => {
  let root: Root;
  let container: HTMLDivElement;
  let deliver: (
    list: Pick<PerformanceObserverEntryList, "getEntriesByName">
  ) => void;
  const disconnect = vi.fn();
  const takeRecords = vi.fn(() => []);
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["setInterval", "clearInterval", "performance"],
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "PerformanceObserver",
      class {
        constructor(callback: typeof deliver) {
          deliver = callback;
        }
        observe = () => undefined;
        disconnect = disconnect;
        takeRecords = takeRecords;
      }
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function mount(frameRate = false, onOpen = vi.fn()) {
    const initial = createSpyglassState(await loadSpyglass(), true);
    function Harness() {
      const { state, ...actions } = useSpyglassState(initial);
      return frameRate
        ? createElement(DeveloperFrameRate, { actions, onOpen, state })
        : createElement(DeveloperStats, { actions, state });
    }
    await act(() => root.render(createElement(Harness)));
  }

  it("counts actual frame submissions, reports idle, and disconnects on unmount", async () => {
    await mount(true);
    const entries = [{ name: "spyglass:render-submit" }] as PerformanceEntry[];
    const byName = vi.fn(() => entries);
    await act(() => {
      deliver({ getEntriesByName: byName });
      vi.advanceTimersByTime(1000);
    });
    expect(byName).toHaveBeenCalledWith("spyglass:render-submit");
    expect(container.querySelector(".spyglass-fps")?.textContent).toContain(
      "1FPS"
    );
    await act(() => vi.advanceTimersByTime(1000));
    expect(container.querySelector(".spyglass-fps")?.textContent).toContain(
      "0FPS"
    );
    await act(() => root.unmount());
    expect(disconnect).toHaveBeenCalledOnce();
    root = createRoot(container);
  });

  it("keeps the counter out of sidebar content", async () => {
    await mount();
    expect(container.querySelector("dialog")).toBeNull();
    expect(
      container.querySelector('[aria-label="Map frames per second"]')
    ).toBeNull();
    expect(container.textContent).toContain("Map composition");
  });

  it("opens development settings from the app-bar counter", async () => {
    const onOpen = vi.fn();
    await mount(true, onOpen);
    await act(() =>
      container.querySelector<HTMLButtonElement>(".spyglass-fps")?.click()
    );
    expect(onOpen).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("Map composition");
  });
});

describe("timings", () => {
  const timings = async () => {
    vi.resetModules();
    return await import("../../src/web/timings");
  };

  afterEach(() => {
    performance.clearMarks();
    performance.clearMeasures();
  });

  const measures = () =>
    performance
      .getEntriesByType("measure")
      .filter((entry) => entry.name.startsWith("spyglass:"))
      .map((entry) => entry.name);

  it("records each point of the load once per page, in order", async () => {
    const { loadMarks, markLoad } = await timings();
    for (const mark of [...loadMarks, ...loadMarks]) {
      markLoad(mark);
    }
    expect(
      performance.getEntriesByType("mark").map((entry) => entry.name)
    ).toEqual([...loadMarks]);
  });

  it("lets work wait for the first frame, or for the map's failure to open", async () => {
    const framed = await timings();
    let done = false;
    const waiting = framed.afterFirstFrame().then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    framed.markLoad("spyglass:first-frame");
    await waiting;
    expect(done).toBe(true);
    await framed.afterFirstFrame();
    const failed = await timings();
    const released = failed.afterFirstFrame();
    failed.releaseFirstFrame();
    await expect(released).resolves.toBeUndefined();
  });

  it("times a stage only in a developer session", async () => {
    const { timeStage } = await timings();
    expect(timeStage(false, "layer:sea", () => 3)).toBe(3);
    expect(measures()).toEqual([]);
    expect(timeStage(true, "layer:sea", () => 4)).toBe(4);
    timeStage(true, "render-submit", () => undefined);
    expect(measures()).toEqual([
      "spyglass:paint:layer:sea",
      "spyglass:render-submit",
    ]);
  });

  it("records a stage that throws, and lets the error through", async () => {
    const { timeStage } = await timings();
    expect(() =>
      timeStage(true, "layer:labels", () => {
        throw new Error("Labels failed.");
      })
    ).toThrow("Labels failed.");
    expect(measures()).toEqual(["spyglass:paint:layer:labels"]);
  });

  it("keeps at most the cap of each stage's measures, starting again at the cap", async () => {
    const { stageMeasureCap, timeStage } = await timings();
    for (let i = 0; i < stageMeasureCap; i += 1) {
      timeStage(true, "layer:sea", () => undefined);
    }
    timeStage(true, "layer:relief", () => undefined);
    expect(measures()).toHaveLength(stageMeasureCap + 1);
    timeStage(true, "layer:sea", () => undefined);
    expect(measures()).toEqual([
      "spyglass:paint:layer:relief",
      "spyglass:paint:layer:sea",
    ]);
  });
});
