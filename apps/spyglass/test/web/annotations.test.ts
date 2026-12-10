// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { latitude } from "../../src/web/data/bindings";
import { inks } from "../../src/web/ladder/ink-ladder";
import { createViewState } from "../../src/web/layout/view-state";
import { defaultChartSettings } from "../../src/web/settings/chart-settings";
import { createChromePresenter } from "../../src/web/ui/chart-chrome-model";
import { chartFrame } from "../../src/web/ui/chart-frame-layout";
import {
  gridReferenceLimits,
  gridReferences,
  latitudeScale,
  marginNoteFits,
  seaCaption,
} from "../../src/web/ui/chart-margin-layout";
import { screenExclusions } from "../../src/web/ui/map-labels/exclusions";
import type { TextMetrics } from "../../src/web/ui/map-labels/measure";
import {
  type Frame,
  keyedElements,
  letter,
  setText,
  squash,
} from "../../src/web/ui/map-labels/text-element";
import { detailLevel } from "../../src/web/view/detail-level";
import {
  twoIslands as data,
  island,
  twoIslands,
} from "../helpers/island-fixture";
import { recordStyleWrites } from "../helpers/style-writes";

describe("annotation exclusions", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("measures only the active shell controls and ignores hidden bars", () => {
    const shell = document.createElement("main");
    shell.className = "spyglass-shell";
    shell.innerHTML =
      '<div class="host"></div><nav class="spyglass-bottom-bar"></nav><div class="spyglass-app-bar"></div>';
    document.body.append(shell);
    const host = shell.querySelector<HTMLElement>(".host");
    const navigation = shell.querySelector<HTMLElement>("nav");
    if (!(host && navigation)) {
      throw new Error("Missing test host");
    }
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue(
      new DOMRect(100, 200, 600, 400)
    );
    vi.spyOn(navigation, "getBoundingClientRect").mockReturnValue(
      new DOMRect(120, 550, 300, 40)
    );
    const appBar = shell.querySelector<HTMLElement>(".spyglass-app-bar");
    if (!appBar) {
      throw new Error("Missing app bar");
    }
    vi.spyOn(appBar, "getBoundingClientRect").mockReturnValue(
      new DOMRect(140, 500, 200, 25)
    );
    const otherBar = appBar.cloneNode() as HTMLElement;
    otherBar.id = "other-view";
    document.body.append(otherBar);
    vi.spyOn(otherBar, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 500, 500)
    );
    expect(screenExclusions(host)).toEqual([
      { bottom: 396, left: 14, right: 326, top: 344 },
      { bottom: 331, left: 34, right: 246, top: 294 },
    ]);
    appBar.hidden = true;
    expect(screenExclusions(host)).toHaveLength(1);
  });
});

describe("chart chrome model", () => {
  const metrics: TextMetrics = {
    baseline: () => 0.8,
    dispose: vi.fn(),
    measure: (text) => text.length * 0.55,
  };
  const everyLayer = {
    "chart-frame": true,
    coordinates: true,
    labels: true,
    "latitude-scale": true,
    "sea-caption": true,
  };

  function frame(): Frame {
    return {
      pixelRatio: 1,
      pixels: 2,
      screen: (x, y) => ({ x: 550 + x, y: 380 + y }),
      state: createViewState(twoIslands, {
        ...defaultChartSettings,
        composition: everyLayer,
      }),
      view: { height: 380, pixelsPerUnit: 2, tilt: 0, width: 550, x: 0, y: 0 },
    };
  }

  it("caps caption typography and omits the caption when interactive furniture covers it", () => {
    const publish = vi.fn();
    const present = createChromePresenter(publish);
    const current = frame();
    present(current, metrics);
    expect(
      publish.mock.lastCall?.[0].notes.map(
        (note: { style: { fontSize: number } }) => note.style.fontSize
      )
    ).toEqual([18]);
    const exclusions = [{ bottom: 720, left: 300, right: 800, top: 560 }];
    present({ ...current, exclusions }, metrics);
    expect(publish.mock.lastCall?.[0].notes).toEqual([]);
    expect(publish).toHaveBeenCalledTimes(2);
    present(
      { ...current, exclusions: exclusions.map((rect) => ({ ...rect })) },
      metrics
    );
    expect(publish).toHaveBeenCalledTimes(2);
    present(current, metrics);
    expect(publish.mock.lastCall?.[0].notes).toHaveLength(1);
  });

  it("does not leave an offscreen sea caption behind after a pan", () => {
    const publish = vi.fn();
    const present = createChromePresenter(publish);
    present(
      { ...frame(), screen: (x, y) => ({ x: x + 550, y: y + 900 }) },
      metrics
    );
    expect(publish.mock.lastCall?.[0].notes).toEqual([]);
  });
});

describe("chart frame", () => {
  const corners =
    "M18 8 L28 18 L18 28 L8 18 Z M382 272 L392 282 L382 292 L372 282 Z";

  it("keeps a lining inset equally from all four edges, without enclosures, when no coordinates are visible", () => {
    const frame = chartFrame(400, 300, []);
    expect(frame.border).toBe("M28 18 H382 V272 M372 282 H18 V28");
    expect(frame.ornament).toBe("");
    expect(frame.panels).toBe("");
  });

  it("splits symmetrically above and below letters, following the first and last positions", () => {
    const references = [
      { edge: "top" as const, halfWidth: 4, position: 100 },
      { edge: "top" as const, halfWidth: 4, position: 200 },
    ];
    const frame = chartFrame(400, 300, references);
    expect(frame.border).toContain("M82 18 L90 10 H210 L218 18 L210 26 H90 Z");
    expect(frame.panels).toBe("M82 18 L90 10 H210 L218 18 L210 26 H90 Z");
    const panned = chartFrame(
      400,
      300,
      references.map((reference) => ({
        ...reference,
        position: reference.position + 20,
      }))
    );
    expect(panned.border).toContain(
      "M102 18 L110 10 H230 L238 18 L230 26 H110 Z"
    );
    expect(chartFrame(400, 300, references.slice(1)).border).toContain(
      "M182 18 L190 10 H210 L218 18 L210 26 H190 Z"
    );
  });

  it("splits equally left and right of the numbers", () => {
    const frame = chartFrame(400, 300, [
      { edge: "left", halfWidth: 6, position: 120 },
    ]);
    expect(frame.border).toContain(
      "M18 100 L10 108 V132 L18 140 L26 132 V108 Z"
    );
  });

  it("joins the row and column at the points of the persistent diamond", () => {
    const frame = chartFrame(400, 300, [
      { edge: "top", halfWidth: 4, position: 40 },
      { edge: "left", halfWidth: 6, position: 40 },
    ]);
    expect(frame.corner).toBe(corners);
    expect(frame.panels).toContain("M28 18 L36 10");
    expect(frame.panels).toContain("M18 28 L10 36");
  });

  it("keeps the corner and both closing Vs visible and stable while between the outer limits", () => {
    for (const shift of [0, -25, -75]) {
      const frame = chartFrame(400, 300, [
        { edge: "top", halfWidth: 4, position: -100 + shift },
        { edge: "top", halfWidth: 4, position: 600 + shift },
        { edge: "left", halfWidth: 6, position: -100 + shift },
        { edge: "left", halfWidth: 6, position: 500 + shift },
      ]);
      expect(frame.corner).toBe(corners);
      expect(frame.border).toContain("H362 L370 18 L362 26");
      expect(frame.border).toContain("V262 L18 270 L26 262");
      expect(frame.border).toContain("M376 18 H382 V272 M372 282 H18 V276");
      expect(frame.ornament).toContain("M373 15 L376 18 L373 21 L370 18 Z");
    }
  });

  it("returns to the single lining after the entire coordinate range passes the edge", () => {
    const frame = chartFrame(400, 300, [
      { edge: "top", halfWidth: 4, position: -100 },
      { edge: "top", halfWidth: 4, position: -50 },
    ]);
    expect(frame.border).toBe("M28 18 H382 V272 M372 282 H18 V28");
    expect(frame.ornament).toBe("");
  });

  it("moves the V inward with the actual limit and leaves a single rule beyond it", () => {
    const frame = chartFrame(400, 300, [
      { edge: "top", halfWidth: 4, position: -100 },
      { edge: "top", halfWidth: 4, position: 300 },
      { edge: "left", halfWidth: 6, position: -100 },
      { edge: "left", halfWidth: 6, position: 200 },
    ]);
    expect(frame.border).toContain("H310 L318 18 L310 26");
    expect(frame.border).toContain("V212 L18 220 L26 212");
    expect(frame.border).toContain("M324 18 H382 V272 M372 282 H18 V226");
  });

  it("gives disconnected starts the same diamond finials and clearances as their far ends", () => {
    const frame = chartFrame(400, 300, [
      { edge: "top", halfWidth: 4, position: -100 },
      { edge: "top", halfWidth: 4, position: 200 },
      { edge: "left", halfWidth: 6, position: 120 },
    ]);
    expect(frame.corner).toBe(corners);
    expect(frame.panels).toContain("M30 18 L38 10");
    expect(frame.border).toContain("M28 18 H28");
    expect(frame.ornament).toContain("M27 15 L30 18 L27 21 L24 18 Z");
    expect(frame.ornament).toContain("M18 94 L21 97 L18 100 L15 97 Z");
  });

  it("keeps the same corner diamond when detached, joined, or without coordinate rows", () => {
    const states = [
      [],
      [{ edge: "top" as const, halfWidth: 4, position: 150 }],
      [
        { edge: "top" as const, halfWidth: 4, position: -100 },
        { edge: "left" as const, halfWidth: 6, position: -100 },
      ],
    ];
    for (const references of states) {
      expect(chartFrame(400, 300, references).corner).toBe(corners);
    }
  });
});

describe("margin notes", () => {
  const view = { height: 500, pixelsPerUnit: 2, width: 500, x: 0, y: 0 };

  it("prints lettered columns and numbered rows from the chart corner", () => {
    const printed = gridReferences(view, data);
    const texts = printed.map((reference) => reference.text);
    expect(texts).toContain("A");
    expect(texts).toContain("C");
    expect(texts).toContain("2");
    const column = printed.find((reference) => reference.text === "C");
    expect(column?.y).toBeCloseTo(-250 + 9 / Math.cos(0.7));
    const row = printed.find((reference) => reference.text === "2");
    expect(row?.x).toBe(-241);
    const panned = gridReferences({ ...view, x: 90 }, data);
    expect(panned.some((reference) => reference.text === "C")).toBe(true);
  });

  it("numbers the dependency layers on their rows, the foundation to the south", () => {
    const layered = {
      ...data,
      packageLayers: { island: 0, "one-up": 1, other: null, "two-up": 2 },
      territories: [
        ...data.territories,
        { ...island, id: "one-up", label: "One up", x: -300, y: -220 },
        { ...island, id: "two-up", label: "Two up", x: 300, y: -440 },
      ],
    };
    const scale = latitudeScale(
      layered,
      { height: 1200, pixelsPerUnit: 1, width: 900, x: 0, y: -220 },
      1,
      0
    );
    expect(scale?.ticks.map((tick) => tick.text)).toEqual([
      "FOUNDATION · 0",
      "LAYER 1",
      "LAYER 2",
    ]);
    const tickAt = (text: string) =>
      scale?.ticks.find((tick) => tick.text === text)?.y;
    expect(tickAt("LAYER 1")).toBe(latitude(1));
    expect(tickAt("LAYER 2")).toBe(latitude(2));
    expect(scale?.x).toBe(450 - 34);
    expect(scale?.plated).toBe(false);
  });

  it("lets the latitude scale give way at island zoom, so it never prints over an island", () => {
    const scaleAt = (pixelsPerUnit: number) =>
      latitudeScale(
        { ...data, packageLayers: { island: 0 } },
        { height: 800, pixelsPerUnit, width: 600, x: 0, y: 0 },
        detailLevel(pixelsPerUnit).scale,
        0
      );
    expect(scaleAt(1)?.ticks.map((tick) => tick.text)).toContain(
      "FOUNDATION · 0"
    );
    expect(scaleAt(1)?.opacity).toBe(1);
    expect(scaleAt(2.2)).toBeNull();
  });

  it("draws no latitude scale without placed layers, and stops above the legend", () => {
    const wide = { height: 1200, pixelsPerUnit: 1, width: 900, x: 0, y: -220 };
    expect(
      latitudeScale({ ...data, packageLayers: {} }, wide, 1, 0)
    ).toBeNull();
    const foundation = { ...data, packageLayers: { island: 0 } };
    const low = { height: 800, pixelsPerUnit: 1, width: 600, x: 0, y: -300 };
    expect(latitudeScale(foundation, low, 1, 0)?.ticks).toHaveLength(1);
    expect(latitudeScale(foundation, low, 1, 200)).toBeNull();
  });

  it("sets the latitude scale on a paper plate on a narrow screen, where islands reach the margin", () => {
    const plated = (width: number) =>
      latitudeScale(
        { ...data, packageLayers: { island: 0 } },
        { height: 800, pixelsPerUnit: 1, width, x: 0, y: 0 },
        1,
        0
      )?.plated;
    expect(plated(390)).toBe(true);
    expect(plated(1500)).toBe(false);
  });

  it("sets the sea's caption under the southern margin in map units", () => {
    const [name, ...rest] = seaCaption(data);
    expect(rest).toEqual([]);
    expect(name).toMatchObject({
      font: { face: "Georgia", italic: true },
      ink: inks.seaCaption,
      size: 14,
      x: 0,
      y: 250 - 38,
    });
  });

  it("keeps the chart limits when A scrolls out and stops lettering at the final cell", () => {
    const limits = gridReferenceLimits(data);
    expect(
      limits
        .filter((reference) => reference.edge === "top")
        .map((reference) => reference.text)
    ).toEqual(["A", "F"]);
    expect(
      gridReferences(view, data).some((reference) => reference.text === "A")
    ).toBe(true);
    const panned = gridReferences({ ...view, x: 40 }, data);
    expect(panned.some((reference) => reference.text === "A")).toBe(false);
    expect(gridReferenceLimits(data)).toEqual(limits);
    const far = gridReferences({ ...view, x: 300, y: 300 }, data);
    expect(
      far
        .filter((reference) => reference.edge === "top")
        .map((reference) => reference.text)
    ).toEqual(["E", "F"]);
    expect(
      far
        .filter((reference) => reference.edge === "left")
        .every((reference) => Number(reference.text) <= 6)
    ).toBe(true);
  });

  it.each([0, (55 * Math.PI) / 180])(
    "keeps coordinates 18 screen pixels from the edge at tilt %s",
    (tilt) => {
      const tilted = { ...view, tilt };
      const column = gridReferences(tilted, data).find(
        (reference) => reference.edge === "top"
      );
      expect(column).toBeDefined();
      expect(
        ((column?.y ?? 0) - tilted.y + tilted.height / 2) *
          tilted.pixelsPerUnit *
          Math.cos(tilt)
      ).toBeCloseTo(18);
      const foundation = { ...data, packageLayers: { island: 0 } };
      const nearFoot = {
        height: 800,
        pixelsPerUnit: 1,
        tilt,
        width: 600,
        x: 0,
        y: -300,
      };
      if (tilt === 0) {
        expect(latitudeScale(foundation, nearFoot, 1, 0)?.ticks).toHaveLength(
          1
        );
      } else {
        expect(latitudeScale(foundation, nearFoot, 1, 0)).toBeNull();
      }
    }
  );

  it.each([
    { height: 760, width: 1100 },
    { height: 844, width: 390 },
  ])(
    "keeps decorative margin notes clear of navigation at $width by $height",
    (viewport) => {
      const navigation = {
        bottom: viewport.height - 24,
        left: 16,
        right: viewport.width - 16,
        top: viewport.height - 86,
      };
      expect(
        marginNoteFits(
          {
            bottom: viewport.height - 60,
            left: 40,
            right: 300,
            top: viewport.height - 76,
          },
          viewport,
          [navigation]
        )
      ).toBe(false);
      expect(
        marginNoteFits(
          {
            bottom: viewport.height - 110,
            left: 40,
            right: 300,
            top: viewport.height - 130,
          },
          viewport,
          [navigation]
        )
      ).toBe(true);
      expect(
        marginNoteFits(
          { bottom: 220, left: -10, right: 300, top: 200 },
          viewport
        )
      ).toBe(false);
      expect(
        marginNoteFits(
          {
            bottom: viewport.height + 30,
            left: 40,
            right: 300,
            top: viewport.height + 10,
          },
          viewport
        )
      ).toBe(false);
    }
  );
});

describe("text element", () => {
  it("keeps an entry per key across reconciles, retires the keys no longer shown, and visits each in order", () => {
    const made: string[] = [];
    const retired: string[] = [];
    const entries = keyedElements<string, { id: string; n: number }, string>({
      create: (value) => {
        made.push(value.id);
        return `entry ${value.id}`;
      },
      key: (value) => value.id,
      retire: (entry) => retired.push(entry),
    });
    const visited: [string, number][] = [];
    entries.reconcile(
      [
        { id: "a", n: 1 },
        { id: "b", n: 2 },
      ],
      (entry, value) => visited.push([entry, value.n])
    );
    expect(made).toEqual(["a", "b"]);
    expect(visited).toEqual([
      ["entry a", 1],
      ["entry b", 2],
    ]);
    expect(entries.size).toBe(2);
    entries.reconcile(
      [
        { id: "c", n: 3 },
        { id: "a", n: 4 },
      ],
      () => undefined
    );
    expect(made).toEqual(["a", "b", "c"]);
    expect(retired).toEqual(["entry b"]);
    expect(entries.get("a")).toBe("entry a");
    expect(entries.get("b")).toBeUndefined();
    expect(entries.size).toBe(2);
  });

  it("letters an element once, and again only when its font, ink or halo changes", () => {
    const element = document.createElement("span");
    const writes = recordStyleWrites(element);
    const font = { face: "SpyglassBody", letterSpacing: 0.1 } as const;
    letter(element, font, inks.label, 3);
    expect(element.style.fontFamily).toBe("SpyglassBody, sans-serif");
    expect(element.style.letterSpacing).toBe("0.1em");
    expect(element.style.color).toBe(inks.label);
    expect(writes).toEqual([
      "fontFamily",
      "fontStyle",
      "letterSpacing",
      "color",
      "webkitTextStroke",
    ]);
    writes.length = 0;
    letter(element, { ...font }, inks.label, 3);
    expect(writes).toEqual([]);
    letter(element, font, inks.selection, 6);
    expect(writes).toHaveLength(5);
    expect(element.style.color).toBe(inks.selection);
  });

  const metrics: TextMetrics = {
    baseline: () => 0.8,
    dispose: () => undefined,
    measure: (text) => text.length * 0.5,
  };

  const frame = {
    pixelRatio: 1,
    pixels: 1,
    screen: () => ({ x: 0, y: 0 }),
    state: {} as never,
    view: { height: 1, pixelsPerUnit: 1, width: 1, x: 0, y: 0 },
  };

  it("sets a text at its size, centred on a point, its baseline or its middle on it, snapped to the device's pixels", () => {
    const element = document.createElement("span");
    const font = { face: "Georgia", letterSpacing: 0 } as const;
    setText(
      element,
      {
        align: "baseline",
        at: { x: 100, y: 50 },
        font,
        size: 10,
        text: "name",
      },
      frame,
      metrics
    );
    expect(element.style.fontSize).toBe("10px");
    expect(element.style.transform).toBe(
      `translate(90px, ${Math.round(50 - squash * 8)}px) scaleY(${squash})`
    );
    setText(
      element,
      { align: "middle", at: { x: 100, y: 50 }, font, size: 10, text: "name" },
      frame,
      metrics
    );
    expect(element.style.transform).toBe(
      `translate(90px, ${Math.round(50 - squash * 5)}px) scaleY(${squash})`
    );
    setText(
      element,
      {
        align: "baseline",
        at: { x: 100, y: 50 },
        font,
        size: 10,
        text: "name",
        width: 40,
      },
      { ...frame, pixelRatio: 2 },
      metrics
    );
    expect(element.style.transform).toBe(
      `translate(80px, ${Math.round((50 - squash * 8) * 2) / 2}px) scaleY(${squash})`
    );
  });
});
