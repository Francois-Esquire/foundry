// @vitest-environment happy-dom
import { act, createElement, useCallback, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIslands } from "../../src/web/islands/gpu/islands/api/islands";
import { defaultChartSettings } from "../../src/web/settings/chart-settings";
import { defaultSceneComposition } from "../../src/web/settings/scene-composition";
import { readSession } from "../../src/web/ui/app";
import type {
  ChromeContext,
  ChromeEntry,
} from "../../src/web/ui/chrome-entries";
import { CompassSidebar } from "../../src/web/ui/compass-sidebar";
import { IslandsMap } from "../../src/web/ui/islands-map";
import { MapKey } from "../../src/web/ui/map-key";
import { createSpyglassState } from "../../src/web/ui/spyglass-state";
import Spyglass from "../../src/web/ui/spyglass-view";
import { useSpyglassState } from "../../src/web/ui/use-spyglass-state";
import { loadSpyglass } from "../helpers/reference-spyglass";
import { setupViewerDom } from "../helpers/viewer-dom";

const fake = await vi.hoisted(async () =>
  (await import("../helpers/fake-islands")).createFakeIslandsFactory()
);

vi.mock("../../src/web/islands/gpu/islands/api/islands", () => ({
  createIslands: vi.fn(() => fake.create()),
  DEFAULT_ISLANDS_SETTINGS: { selection: false, waveAmplitude: 1 },
}));
vi.mock("../../src/web/islands-host/chart", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../src/web/islands-host/chart")
  >()),
  loadIslandsChart: vi.fn(async () => ({
    chart: { foundations: [], islands: [], modules: [] },
    notes: [],
  })),
}));

describe("spyglass shell", () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    vi.clearAllMocks();
    fake.reset();
    ({ container, root } = setupViewerDom());
  });
  afterEach(async () => {
    await act(() => root.unmount());
    container.remove();
  });

  const islands = () => fake.latest();

  async function drawFrame() {
    await act(() => islands().emit("frame", { cpuMs: 1 }));
  }

  async function mount(options: { ready?: boolean } = {}) {
    const data = await loadSpyglass();
    await act(async () => {
      root.render(createElement(Spyglass, { data }));
    });
    if (options.ready !== false) {
      await drawFrame();
    }
    return data;
  }
  function button(name: string): HTMLButtonElement {
    const result = [...container.querySelectorAll("button")]
      .filter(
        (element) =>
          !element.closest("dialog") || element.closest("dialog")?.open
      )
      .find(
        (element) =>
          element.getAttribute("aria-label") === name ||
          element.textContent === name
      );
    if (!result) {
      throw new Error(`Missing ${name}`);
    }
    return result;
  }
  it("starts with the map, compass control and two labelled bottom bar buttons", async () => {
    await mount();
    expect(container.querySelector("canvas")).not.toBeNull();
    expect(
      [...container.querySelectorAll(".spyglass-bottom-bar button")].map(
        (element) => element.getAttribute("aria-label")
      )
    ).toEqual(["Spyglass", "Legend"]);
    expect(button("Legend").textContent).toBe("Legend");
    expect(button("Legend").querySelector("svg")).not.toBeNull();
    expect(
      container.querySelector<HTMLDialogElement>("#spyglass-sheet")?.open
    ).toBe(false);
    expect(container.textContent).not.toContain("Find a place");
    expect(container.querySelector(".spyglass-panel")).toBeNull();
    expect(container.querySelector(".spyglass-legend")).toBeNull();
  });
  it("opens the legend in a modal sheet and restores trigger focus on close", async () => {
    await mount();
    const trigger = button("Legend");
    trigger.focus();
    await act(() => trigger.click());
    expect(
      container.querySelector<HTMLDialogElement>("#spyglass-sheet")?.open
    ).toBe(true);
    expect(container.querySelector("#spyglass-sheet h1")?.textContent).toBe(
      "Legend"
    );
    expect(trigger.textContent).toBe("Legend");
    expect(container.querySelector('[aria-label="Map legend"]')).not.toBeNull();
    const close = button("Close sheet");
    close.focus();
    await act(() =>
      close.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "Tab",
        })
      )
    );
    expect(document.activeElement).toBe(
      button("Close sheet; drag down to dismiss")
    );
    await act(() => button("Close sheet").click());
    expect(
      container.querySelector<HTMLDialogElement>("#spyglass-sheet")?.open
    ).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(trigger.textContent).toBe("Legend");
  });
  it("dismisses the Spyglass sheet on native Escape cancellation", async () => {
    await mount();
    await act(() => button("Spyglass").click());
    expect(container.querySelector("#spyglass-sheet h1")?.textContent).toBe(
      "Spyglass"
    );
    await act(() =>
      container
        .querySelector<HTMLDialogElement>("#spyglass-sheet")
        ?.dispatchEvent(new Event("cancel", { cancelable: true }))
    );
    expect(
      container.querySelector<HTMLDialogElement>("#spyglass-sheet")?.open
    ).toBe(false);
  });
  it("zooms and frames the whole spyglass without rebuilding the map when the controls open", async () => {
    await mount();
    const count = vi.mocked(createIslands).mock.calls.length;
    await act(() => button("Open chart controls").click());
    const map = islands();
    await act(() => button("Zoom in").click());
    expect(map.setView).toHaveBeenLastCalledWith(
      expect.objectContaining({ distance: 1000 / 1.35 })
    );
    await act(() => button("Whole spyglass").click());
    expect(map.frame).toHaveBeenCalledWith(null);
    expect(vi.mocked(createIslands).mock.calls.length).toBe(count);
  });
  it("turns the waves off through Islands' settings in the Rendering section", async () => {
    await mount();
    await act(() => button("Open chart controls").click());
    await act(() => button("Rendering").click());
    expect(container.textContent).toContain("Atmosphere");
    const labels = [
      ...container.querySelectorAll(".spyglass-layer-control"),
    ].map((element) => element.textContent);
    expect(labels).toEqual(["Water motion"]);
    const waves = container.querySelector<HTMLInputElement>(
      'input[name="waves"]'
    );
    expect(waves?.checked).toBe(true);
    await act(() => waves?.click());
    expect(waves?.checked).toBe(false);
    expect(islands().setSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ waveAmplitude: 0 })
    );
    await act(() => waves?.click());
    expect(islands().setSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ waveAmplitude: 1 })
    );
  });
  it("sets the camera angle in the Rendering section without rebuilding the map", async () => {
    await mount();
    const map = islands();
    const count = vi.mocked(createIslands).mock.calls.length;
    await act(() => button("Open chart controls").click());
    await act(() => button("Rendering").click());
    const angle = container.querySelector<HTMLSelectElement>(
      'select[name="angle"]'
    );
    expect([...(angle?.options ?? [])].map((option) => option.text)).toEqual([
      "Top-down (90°)",
      "Chart (50°)",
      "Isometric (55°)",
    ]);
    expect(angle?.value).toBe("chart");
    await act(() => {
      if (angle) {
        angle.value = "top-down";
        angle.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    expect(map.setView).toHaveBeenLastCalledWith(
      expect.objectContaining({ pitch: Math.PI / 2 })
    );
    const elevation = container.querySelector<HTMLInputElement>(
      'input[name="elevation"]'
    );
    await act(() => {
      if (elevation) {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value"
        )?.set?.call(elevation, "70");
        elevation.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    expect(map.setView).toHaveBeenLastCalledWith(
      expect.objectContaining({ pitch: (70 * Math.PI) / 180 })
    );
    expect(angle?.value).toBe("custom");
    expect(vi.mocked(createIslands).mock.calls.length).toBe(count);
  });
  it("writes what Islands chose to the snapshot's selection, and Escape clears it", async () => {
    const data = await mount();
    const territory = data.territories.find((item) => item.files.length > 0);
    const file = territory?.files[0];
    if (!(territory && file)) {
      throw new Error("The fixture has no island with files.");
    }
    const map = islands();
    expect(map.select).toHaveBeenLastCalledWith(null);
    await act(() =>
      map.emit("select", {
        id: file.id,
        islands: [territory.id],
        kind: "module",
        name: file.id,
      })
    );
    expect(map.select).toHaveBeenLastCalledWith(file.id);
    await act(() =>
      map.emit("select", {
        id: territory.id,
        islands: [territory.id],
        kind: "island",
        name: territory.id,
      })
    );
    expect(map.select).toHaveBeenLastCalledWith(territory.id);
    expect(map.frame).toHaveBeenLastCalledWith(territory.id);
    await act(() =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    );
    expect(map.select).toHaveBeenLastCalledWith(null);
    expect(map.frame).toHaveBeenLastCalledWith(null);
  });
  it("lets the selection go and frames the overview on Whole spyglass", async () => {
    const data = await mount();
    const [territory] = data.territories;
    if (!territory) {
      throw new Error("The fixture has no island.");
    }
    const map = islands();
    await act(() =>
      map.emit("select", {
        id: territory.id,
        islands: [territory.id],
        kind: "island",
        name: territory.id,
      })
    );
    expect(map.select).toHaveBeenLastCalledWith(territory.id);
    await act(() => button("Open chart controls").click());
    await act(() => button("Whole spyglass").click());
    expect(map.frame).toHaveBeenLastCalledWith(null);
    expect(map.select).toHaveBeenLastCalledWith(null);
  });

  it("lets the handle dismiss, snaps back on a short drag, and cancels safely", async () => {
    await mount();
    const trigger = button("Legend");
    await act(() => trigger.click());
    const handle = button("Close sheet; drag down to dismiss");
    const sheet = handle.closest("dialog");
    Object.defineProperty(handle, "setPointerCapture", { value: vi.fn() });
    Object.defineProperty(sheet, "clientHeight", { value: 400 });
    const pointer = async (type: string, y: number) => {
      await act(() =>
        handle.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            button: 0,
            clientY: y,
            isPrimary: true,
            pointerId: 1,
          })
        )
      );
    };
    await pointer("pointerdown", 100);
    await pointer("pointermove", 130);
    expect(sheet?.style.translate).toBe("0 30px");
    await pointer("pointerup", 130);
    expect(sheet?.open).toBe(true);
    expect(sheet?.style.translate).toBe("");
    await pointer("pointerdown", 100);
    await pointer("pointermove", 220);
    await pointer("pointercancel", 220);
    expect(sheet?.open).toBe(true);
    expect(sheet?.style.translate).toBe("");
    await pointer("pointerdown", 100);
    await pointer("pointermove", 220);
    await pointer("pointerup", 220);
    expect(sheet?.open).toBe(false);
    expect(document.activeElement).toBe(trigger);
    await act(() => trigger.click());
    await act(() => handle.click());
    expect(sheet?.open).toBe(false);
  });

  it("opens settings only from the compass and restores trigger focus", async () => {
    await mount();
    const compass = button("Open chart controls");
    const sidebar =
      container.querySelector<HTMLDialogElement>("#spyglass-sidebar");
    expect(
      container.querySelector(
        '.spyglass-bottom-bar [aria-controls="spyglass-sidebar"]'
      )
    ).toBeNull();
    expect(
      container.querySelector(".spyglass-bottom-bar")?.textContent
    ).not.toContain("Rendering");
    await act(() => compass.click());
    expect(sidebar?.open).toBe(true);
    expect(sidebar?.textContent).toContain("Camera angle");
    await act(() => button("Close chart controls").click());
    expect(sidebar?.open).toBe(false);
    expect(document.activeElement).toBe(compass);
  });

  it("keeps navigation and the detail toggles in the top bar", async () => {
    await mount();
    const bar = container.querySelector('[aria-label="Map controls"]');
    expect(button("Zoom in").closest("nav")).toBe(bar);
    expect(button("Zoom out").closest("nav")).toBe(bar);
    expect(button("Whole spyglass").closest("nav")).toBe(bar);
    expect(
      [...container.querySelectorAll('[aria-label="Map details"] button')].map(
        (element) => element.textContent
      )
    ).toEqual(["Labels", "Ruler"]);
    await act(() => button("Zoom out").click());
    expect(islands().setView).toHaveBeenLastCalledWith(
      expect.objectContaining({ distance: 1000 * 1.35 })
    );
    expect(
      container.querySelector<HTMLDialogElement>("#spyglass-sidebar")?.open
    ).toBe(false);
  });

  it("keeps the app bar active while the modeless settings panel is open", async () => {
    await mount();
    const sidebar =
      container.querySelector<HTMLDialogElement>("#spyglass-sidebar");
    if (!sidebar) {
      throw new Error("Missing sidebar");
    }
    const show = vi.spyOn(sidebar, "show");
    const showModal = vi.spyOn(sidebar, "showModal");
    await act(() => button("Open chart controls").click());
    expect(show).toHaveBeenCalledOnce();
    expect(showModal).not.toHaveBeenCalled();
    const map = islands();
    await act(() => button("Zoom in").click());
    expect(map.setView).toHaveBeenCalledWith(
      expect.objectContaining({ distance: 1000 / 1.35 })
    );
    expect(sidebar.open).toBe(true);
    await act(() =>
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "Escape",
        })
      )
    );
    expect(sidebar.open).toBe(false);
    expect(map.frame).not.toHaveBeenCalled();
  });

  it("enables controls opened during startup as soon as Islands draws its first frame", async () => {
    await mount({ ready: false });
    await act(() => button("Open chart controls").click());
    const waves = container.querySelector<HTMLInputElement>(
      'input[name="waves"]'
    );
    expect(waves?.disabled).toBe(true);
    expect(button("Zoom in").closest("fieldset")?.disabled).toBe(true);
    await drawFrame();
    expect(waves?.disabled).toBe(false);
    expect(button("Zoom in").closest("fieldset")?.disabled).toBe(false);
    await act(() => waves?.click());
    expect(islands().setSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ waveAmplitude: 0 })
    );
  });

  it("keeps global reset above keyboard-accessible tabs and retains settings across tabs", async () => {
    await mount();
    await act(() => button("Open chart controls").click());
    const sidebar = container.querySelector("#spyglass-sidebar");
    const reset = button("Reset visualization");
    const tabs = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ];
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Rendering", "Stats"]);
    expect(reset.closest("[role=tabpanel]")).toBeNull();
    expect(sidebar?.querySelector(".spyglass-sidebar-actions button")).toBe(
      reset
    );
    const waves = () =>
      container.querySelector<HTMLInputElement>('input[name="waves"]');
    await act(() => waves()?.click());
    await act(() =>
      tabs[0]?.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" })
      )
    );
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[1]);
    await act(() => button("Rendering").click());
    expect(waves()?.checked).toBe(false);
    await act(() => reset.click());
    expect(waves()?.checked).toBe(true);
  });
});

describe("session entry", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("opens a reader's session from a built page without ?dev", () => {
    vi.stubEnv("DEV", false);
    expect(readSession("")).toEqual({
      developer: false,
      mapOnly: false,
    });
    expect(readSession("?view=map")).toEqual({
      developer: false,
      mapOnly: true,
    });
  });

  it("enables development only on the dev server, without a production query bypass", () => {
    vi.stubEnv("DEV", false);
    expect(readSession("?dev").developer).toBe(false);
    expect(readSession("?view=map&dev=1")).toEqual({
      developer: false,
      mapOnly: true,
    });
    vi.stubEnv("DEV", true);
    expect(readSession("").developer).toBe(true);
  });

  it("ignores the removed demonstration scene query", () => {
    vi.stubEnv("DEV", true);
    expect(readSession("?scene=harbor")).toEqual(readSession(""));
  });
});

describe("compass sidebar", () => {
  it("mounts declarative extensions directly when the sidebar opens and passes the shared context", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const initial = createSpyglassState(await loadSpyglass());
    const content = vi.fn(({ state }: ChromeContext) =>
      createElement(
        "p",
        null,
        `Extension: ${state.developer ? "developer" : "reader"}`
      )
    );
    const entries: ChromeEntry[] = [
      {
        component: content,
        description: "An extension",
        id: "extra",
        title: "Extra tools",
      },
    ];
    function Harness() {
      const { state, ...actions } = useSpyglassState(initial);
      const [open, setOpen] = useState(false);
      const opener = useRef<HTMLButtonElement>(null);
      const show = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
        opener.current = event.currentTarget;
        setOpen(true);
      }, []);
      const close = useCallback(() => setOpen(false), []);
      return createElement(CompassSidebar, {
        context: { actions, state },
        entries,
        onClose: close,
        onOpen: show,
        open,
        opener,
      });
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(() => root.render(createElement(Harness)));
      expect(content).not.toHaveBeenCalled();
      await act(() =>
        container
          .querySelector<HTMLButtonElement>(".spyglass-compass-control")
          ?.click()
      );
      expect(container.textContent).toContain("Extra tools");
      expect(content).toHaveBeenCalled();
      expect(container.textContent).toContain("Extension: reader");
      expect(container.querySelector("#spyglass-sidebar details")).toBeNull();
      await act(() =>
        container
          .querySelector<HTMLButtonElement>(
            '[aria-label="Close chart controls"]'
          )
          ?.click()
      );
      expect(container.textContent).not.toContain("Extension: reader");
    } finally {
      await act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});

describe("map key", () => {
  async function state() {
    return createSpyglassState(await loadSpyglass());
  }

  it("leads with what the islands mean, and has no controls", async () => {
    const html = renderToStaticMarkup(
      createElement(MapKey, { state: await state() })
    );
    expect(html).toContain("Islands are packages.");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<input");
  });

  it("names the shared banks only for a spyglass with foundations", async () => {
    const current = await state();
    const withBanks = renderToStaticMarkup(
      createElement(MapKey, {
        state: {
          ...current,
          data: {
            ...current.data,
            foundations: current.data.foundations?.length
              ? current.data.foundations
              : [{} as never],
          },
        },
      })
    );
    expect(withBanks).toContain("Shallow banks are shared dependencies.");
    const without = renderToStaticMarkup(
      createElement(MapKey, {
        state: { ...current, data: { ...current.data, foundations: [] } },
      })
    );
    expect(without).not.toContain("Shallow banks");
  });

  it("says how to leave a selection", async () => {
    const current = await state();
    const html = renderToStaticMarkup(
      createElement(MapKey, {
        state: { ...current, selection: { territoryId: "any" } },
      })
    );
    expect(html).toContain("Escape returns to the whole map.");
  });
});

describe("spyglass state", () => {
  it("retains the canonical survey and isolates mutable settings between maps", async () => {
    const data = await loadSpyglass();
    const first = createSpyglassState(data);
    const second = createSpyglassState(data);
    expect(first.data).toBe(data);
    expect(second.data).toBe(data);
    expect(first.chartSettings).not.toBe(second.chartSettings);
    expect(first.chartSettings.composition).not.toBe(
      second.chartSettings.composition
    );
    expect(first.chartSettings.composition).not.toBe(defaultSceneComposition);
    expect(second.chartSettings).toEqual(defaultChartSettings);
    expect(defaultChartSettings.composition).toEqual(defaultSceneComposition);
  });

  it("renders a map from explicit state without shell bindings or a provider", async () => {
    const state = createSpyglassState(await loadSpyglass());
    const markup = renderToStaticMarkup(
      createElement(IslandsMap, {
        onEscape: vi.fn(),
        onSelect: vi.fn(),
        state,
      })
    );
    expect(markup).toContain('aria-label="Interactive spyglass"');
    expect(markup).not.toContain("Find a place");
    expect(markup).not.toContain('aria-label="Spyglass controls"');
    expect(markup).not.toContain("spyglass-navigation");
  });

  it("composes the same map inside the shell or alone", async () => {
    const data = await loadSpyglass();
    const full = renderToStaticMarkup(createElement(Spyglass, { data }));
    const bare = renderToStaticMarkup(
      createElement(Spyglass, { data, mapOnly: true })
    );
    expect(full).toContain("spyglass-shell");
    expect(full).toContain('aria-label="Interactive spyglass"');
    expect(full).toContain('aria-label="Spyglass controls"');
    expect(bare).toContain('aria-label="Interactive spyglass"');
    expect(bare).not.toContain("spyglass-shell");
    expect(bare).not.toContain('aria-label="Spyglass controls"');
  });
});
