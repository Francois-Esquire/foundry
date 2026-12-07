// @vitest-environment happy-dom

import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SpyglassData } from "../../src/web/data/types";
import { inks } from "../../src/web/ladder/ink-ladder";
import {
  labelCandidates,
  placeLabels,
  visibleLabels,
} from "../../src/web/layout/label-candidates";
import type { LabelProjection } from "../../src/web/layout/label-layer";
import {
  flatMarkHeight,
  type LabelPlace,
  labelPlaneHeight,
  labelWorldPoint,
  type MapLabel,
  type TextMeasure,
} from "../../src/web/layout/labels";
import { createViewState } from "../../src/web/layout/view-state";
import {
  defaultChartSettings,
  readerParams,
} from "../../src/web/settings/chart-settings";
import type {
  SceneComposition,
  SceneLayerId,
} from "../../src/web/settings/scene-composition";
import { ChartChrome } from "../../src/web/ui/chart-chrome";
import {
  type ChartChromeModel,
  createChromePresenter,
} from "../../src/web/ui/chart-chrome-model";
import { gridReferences } from "../../src/web/ui/chart-margin-layout";
import { createLabelsLayer } from "../../src/web/ui/map-labels/labels-layer";
import {
  createTextMetrics,
  type TextMetrics,
} from "../../src/web/ui/map-labels/measure";
import {
  chartTilt,
  elevationTilt,
  type InkView,
} from "../../src/web/view/chart-view";
import { detailLevel, detailVisibility } from "../../src/web/view/detail-level";
import type { FileAt } from "../../src/web/view/file-place";
import { twoIslands as data } from "../helpers/island-fixture";
import { flatScreen, perspectiveCamera } from "../helpers/label-screen";
import { loadSpyglass } from "../helpers/reference-spyglass";
import { recordStyleWrites } from "../helpers/style-writes";

describe("spyglass exploration", () => {
  it("keeps priority labels and rejects overlaps and offscreen labels", async () => {
    const territory = (await loadSpyglass()).territories.find(
      (item) => item.files.length > 0
    );
    const file = territory?.files[0];
    if (!(territory && file)) {
      throw new Error("Missing territory");
    }
    const label: MapLabel = {
      font: { face: "Georgia", letterSpacing: 0 },
      halo: 3,
      height: 10,
      ink: "#665e50",
      kind: "file",
      opacity: 1,
      place: { file, territory },
      territory,
      text: "first",
      width: 20,
      x: 0,
      y: 0,
      z: 0,
    };
    const candidates = [
      label,
      { ...label, text: "overlap", x: 5 },
      { ...label, text: "outside", x: 500 },
      { ...label, text: "separate", x: 35 },
    ];
    expect(
      visibleLabels(
        candidates,
        flatScreen({ height: 100, pixelsPerUnit: 1, width: 100, x: 0, y: 0 })
      ).map((l) => l.text)
    ).toEqual(["first", "separate"]);
  });
});

describe("spyglass detail hierarchy", () => {
  it("keeps interaction detail stable through small zoom reversals", () => {
    let state = { composition: false, files: false };
    state = detailVisibility(state, 4.3, true);
    expect(state.files).toBe(true);
    state = detailVisibility(state, 4, true);
    expect(state.files).toBe(true);
    state = detailVisibility(state, 3.5, true);
    expect(state.files).toBe(false);
    state = detailVisibility(state, 7.1, true);
    expect(state.composition).toBe(true);
    state = detailVisibility(state, 6.8, true);
    expect(state.composition).toBe(true);
    expect(detailVisibility(state, 6.1, true).composition).toBe(false);
    expect(detailVisibility(state, 8, false).composition).toBe(false);
  });
  it("keeps specks at full strength under the regions, then restores full files, the latitude scale giving way to the regions", () => {
    expect(detailLevel(0.8, true)).toEqual({
      composition: 0,
      districts: 0,
      files: 0,
      scale: 1,
      specks: 1,
    });
    expect(detailLevel(2, true)).toEqual({
      composition: 0,
      districts: 1,
      files: 0,
      scale: 0,
      specks: 1,
    });
    expect(detailLevel(5, true)).toEqual({
      composition: 0,
      districts: 0,
      files: 1,
      scale: 0,
      specks: 0,
    });
    expect(detailLevel(8, true)).toEqual({
      composition: 1,
      districts: 0,
      files: 1,
      scale: 0,
      specks: 0,
    });
  });
  it("crossfades regions and files without losing file marks", () => {
    for (let pixels = 0; pixels <= 12; pixels += 0.1) {
      const level = detailLevel(pixels, true);
      expect(level.districts + level.files).toBeLessThanOrEqual(1.000_001);
      expect(
        Object.values(level).every((value) => value >= 0 && value <= 1)
      ).toBe(true);
    }
    expect(detailLevel(12)).toEqual({
      composition: 0,
      districts: 0,
      files: 1,
      scale: 0,
      specks: 0,
    });
  });
});

describe("label candidates", () => {
  const measure: TextMeasure = (text) => text.length * 0.55;

  function labelsFor(options: {
    data: SpyglassData;
    fileAt?: FileAt;
    fileId?: string | null;
    selected?: string | null;
    view: InkView;
  }): MapLabel[] {
    const fileId = options.fileId ?? null;
    const candidates = labelCandidates(
      {
        data: options.data,
        detail: detailLevel(options.view.pixelsPerUnit),
        ...(options.fileAt && { fileAt: options.fileAt }),
        fileId,
        selected: options.selected ?? null,
        view: options.view,
      },
      measure
    );
    return placeLabels(candidates, flatScreen(options.view), fileId);
  }

  const view = { height: 500, pixelsPerUnit: 2, width: 500, x: 0, y: 0 };

  it("captions each package name with its real file count once zoomed in close, and marks an unplaced island at every zoom", () => {
    const captionsAt = (pixelsPerUnit: number) => {
      const labels = labelsFor({
        data: { ...data, packageLayers: { island: 0, other: null } },
        view: { ...view, pixelsPerUnit, width: 700 * pixelsPerUnit },
      });
      return (text: string) =>
        labels
          .filter((label) => label.kind === "island")
          .find((label) => label.text === text)?.caption;
    };
    const far = captionsAt(1);
    expect(far("Island")).toBe("");
    expect(far("Other")).toBe("NO LAYER");
    const close = captionsAt(2);
    expect(close("Island")).toBe("2 FILES");
    expect(close("Other")).toBe("0 FILES · NO LAYER");
  });

  it("names a file where the map draws it, and at its place on its island where the map has none", () => {
    const close = { ...view, pixelsPerUnit: 5 };
    const drawn = [7, -3] as const;
    const labels = labelsFor({
      data,
      fileAt: (id) => (id === "one" ? drawn : null),
      fileId: "one",
      selected: "island",
      view: close,
    });
    const one = labels.find((label) => label.place?.file?.id === "one");
    const island = data.territories.find((p) => p.id === "island");
    const two = island?.files.find((f) => f.id === "two");
    const twoLabel = labelsFor({
      data,
      fileAt: () => null,
      selected: "island",
      view: close,
    }).find((label) => label.place?.file?.id === "two");
    assert(one && island && two && twoLabel);
    expect(one.x).toBe(drawn[0]);
    expect(one.y).toBeLessThan(drawn[1]);
    expect(twoLabel.x).toBe(island.x + two.x);
  });

  it("sets each label in the ladder's inks and halos, measured in its font", () => {
    const close = { ...view, pixelsPerUnit: 5 };
    const labels = labelsFor({
      data,
      fileId: "one",
      selected: "island",
      view: close,
    });
    const selected = labels.find((label) => label.place?.file?.id === "one");
    const name = labels.find((label) => label.kind === "island");
    const file = labelsFor({ data, selected: "island", view: close }).find(
      (label) => label.place?.file?.id === "two"
    );
    assert(selected && name && file);
    expect(selected).toMatchObject({
      font: { face: "SpyglassBody" },
      halo: 6,
      height: 20 / 5,
      ink: inks.selection,
      kind: "file",
    });
    expect(selected.width).toBeCloseTo("one.ts".length * 0.55 * (20 / 5));
    expect(name).toMatchObject({
      font: { face: "SpyglassDisplay" },
      halo: 6,
      ink: inks.label,
    });
    expect(file).toMatchObject({ halo: 3, ink: inks.label, kind: "file" });
    for (const label of labels) {
      expect(["#b38a32", "#875222"]).not.toContain(label.ink);
    }
  });

  it.each([undefined, 0, (55 * Math.PI) / 180])(
    "sets every anchor on the paper, where the map raises it onto the land, for tilt %s",
    (tilt) => {
      const labels = labelsFor({
        data,
        selected: "island",
        view: { ...view, pixelsPerUnit: 5, tilt },
      });
      const file = labels.find((label) => label.place?.file?.id === "one");
      assert(file?.place?.file);
      expect(file.y).toBeCloseTo(file.place.file.y - 7 / 5);
      for (const label of labels) {
        expect(label.z).toBe(flatMarkHeight);
        expect(labelWorldPoint(label, tilt)).toEqual({
          x: label.x,
          y: label.y,
          z: flatMarkHeight,
        });
      }
    }
  );

  it("reserves UI rectangles on screen before label placement, including the caption below an island name", () => {
    const labels = labelsFor({ data, view });
    const name = labels.find((label) => label.kind === "island");
    assert(name);
    const screen = flatScreen(view);
    const at = screen.at(name);
    const tall = name.height * view.pixelsPerUnit;
    const titleBlocker = {
      bottom: at.y,
      left: at.x - 4,
      right: at.x + 4,
      top: at.y - tall / 2,
    };
    expect(placeLabels(labels, screen, null, [titleBlocker])).not.toContain(
      name
    );
    const captionBlocker = {
      ...titleBlocker,
      bottom: at.y + 6,
      top: at.y + 2,
    };
    expect(visibleLabels(labels, screen, [captionBlocker])).not.toContain(name);
    expect(
      visibleLabels(labels, screen, [
        { bottom: 10_001, left: 10_000, right: 10_001, top: 10_000 },
      ])
    ).toContain(name);
  });

  it("keeps what a perspective camera shows on screen, not what a flat rectangle of the chart would", () => {
    const camera = perspectiveCamera({
      distance: 100,
      fieldOfView: Math.PI / 4,
      height: 400,
      pitch: 1.05,
      width: 600,
    });
    const tilt = Math.PI / 2 - 1.05;
    const flatHeight = 400 / (camera.pixelsPerUnit * Math.cos(tilt));
    const [label] = labelsFor({ data, view });
    assert(label);
    const named = (text: string, y: number): MapLabel => ({
      ...label,
      height: 2,
      text,
      width: 10,
      x: 0,
      y,
    });
    const far = named("far", -0.55 * flatHeight);
    const near = named("near", 0.45 * flatHeight);
    expect(Math.abs(far.y)).toBeGreaterThan(flatHeight / 2);
    expect(camera.project(0, far.y).y).toBeGreaterThan(0);
    expect(camera.project(0, far.y).y).toBeLessThan(100);
    expect(near.y).toBeLessThan(flatHeight / 2);
    expect(camera.project(0, near.y).y).toBeGreaterThan(400);
    expect(visibleLabels([far, near], camera.screen)).toEqual([far]);
  });
});

describe("labels layer", () => {
  const only = (...shown: SceneLayerId[]): SceneComposition => ({
    "chart-frame": shown.includes("chart-frame"),
    coordinates: shown.includes("coordinates"),
    labels: shown.includes("labels"),
    "latitude-scale": shown.includes("latitude-scale"),
    "sea-caption": shown.includes("sea-caption"),
  });

  const everyLayer = {
    ...defaultChartSettings,
    composition: only(
      "chart-frame",
      "coordinates",
      "labels",
      "latitude-scale",
      "sea-caption"
    ),
  };

  const metrics: TextMetrics = {
    baseline: () => 0.8,
    dispose: vi.fn(),
    measure: (text) => text.length * 0.55,
  };

  const viewport = { height: 400, width: 600 };

  function cameraAt(pixelsPerUnit: number, tilt = chartTilt) {
    const view: InkView = {
      height: viewport.height / pixelsPerUnit / Math.cos(tilt),
      pixelsPerUnit,
      tilt,
      width: viewport.width / pixelsPerUnit,
      x: 0,
      y: flatMarkHeight * Math.tan(tilt),
    };
    const pan = { x: 0 };
    const screen = (x: number, y: number, z: number) => ({
      x: viewport.width / 2 + (x - pan.x) * pixelsPerUnit,
      y:
        viewport.height / 2 +
        (y * Math.cos(tilt) - z * Math.sin(tilt)) * pixelsPerUnit,
    });
    const project: LabelProjection = () => screen;
    return { pan, project, screen, view };
  }

  function build(pixelsPerUnit: number, tilt = chartTilt) {
    const host = document.createElement("div");
    document.body.append(host);
    const { pan, project, screen, view } = cameraAt(pixelsPerUnit, tilt);
    const published: MapLabel[][] = [];
    const chrome = document.createElement("div");
    document.body.append(chrome);
    const models: ChartChromeModel[] = [];
    const present = createChromePresenter((model) => {
      models.push(model);
      chrome.innerHTML = renderToStaticMarkup(
        createElement(ChartChrome, { model })
      );
    });
    const labelLayer = createLabelsLayer({
      host,
      metrics: () => metrics,
      pixelRatio: () => 1,
      present,
      project,
      publish: (labels) => published.push(labels),
    });
    const layer = {
      ...labelLayer,
      update(
        nextView: Parameters<NonNullable<typeof labelLayer.update>>[0],
        nextState: Parameters<NonNullable<typeof labelLayer.update>>[1],
        time: number
      ) {
        labelLayer.updateAnnotations(nextView, nextState, time);
        labelLayer.update(nextView, nextState, time);
      },
    };
    const state = createViewState(data, everyLayer);
    const root = host.querySelector("section");
    assert(root);
    return {
      chrome,
      host,
      layer,
      models,
      pan,
      published,
      root,
      screen,
      state,
      view,
    };
  }

  let dispose: (() => void) | undefined;
  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = "";
  });

  it("builds the chart as a section of islands, names each for assistive technology, and shows a name only when it is placed", () => {
    const { host, layer, published, root, screen, state, view, chrome } =
      build(2);
    ({ dispose } = layer);
    expect(root.getAttribute("aria-label")).toBe("Chart");
    expect(layer.id).toBe("labels");
    expect(layer.kind).toBe("labels");
    expect(root.className).toBe("spyglass-labels");
    layer.update(view, state, 0);
    const islands = [...root.querySelectorAll(".spyglass-islands > li")];
    expect(islands.map((item) => item.getAttribute("aria-label"))).toEqual([
      "Island, package, 2 files",
      "Other, package, 0 files",
    ]);
    expect(islands.map((item) => item.getAttribute("tabindex"))).toEqual([
      "0",
      "-1",
    ]);
    const [placed] = published;
    assert(placed);
    expect(placed.map((each) => each.text)).toEqual(["Island"]);
    const names = islands.map((item) =>
      item.querySelector<HTMLElement>(".spyglass-island-name")
    );
    expect(names[0]?.hidden).toBe(false);
    expect(names[1]?.hidden).toBe(true);
    const [name] = names;
    const [label] = placed;
    assert(name && label?.kind === "island");
    expect(name.textContent).toBe("Island2 FILES");
    expect(name.style.fontSize).toBe(`${label.height * 2}px`);
    expect(name.style.color).toBe(inks.label);
    const size = label.height * 2;
    const width = Math.max(label.width * 2, label.caption.length * 0.55 * 9.5);
    const anchor = screen(label.x, label.y, label.z);
    expect(name.style.transform).toBe(
      `translate(${Math.round(anchor.x - width / 2)}px, ${Math.round(anchor.y - 0.8 * size)}px) scaleY(1)`
    );
    const margin = chrome.querySelector(".spyglass-margin");
    assert(margin);
    expect(
      margin.querySelectorAll(".spyglass-reference").length
    ).toBeGreaterThan(0);
    const reference = margin.querySelector<SVGTextElement>(
      ".spyglass-reference"
    );
    expect(reference?.style.fontSize).toBe("12px");
    expect(reference?.style.fontFamily).toContain("SpyglassDisplay");
    expect(reference?.getAttribute("fill")).toBe("black");
    const outline = margin.querySelector<SVGTextElement>(
      ".spyglass-reference-outline"
    );
    expect(outline?.textContent).toBe(reference?.textContent);
    expect(outline?.getAttribute("fill")).toBe("none");
    expect(outline?.getAttribute("x")).toBe(reference?.getAttribute("x"));
    expect(outline?.getAttribute("y")).toBe(reference?.getAttribute("y"));
    const mask = reference?.closest("mask");
    assert(mask);
    expect(
      margin
        .querySelector(".spyglass-frame-panels")
        ?.parentElement?.getAttribute("mask")
    ).toBe(`url(#${mask.id})`);
    expect(mask.querySelector("rect")?.getAttribute("fill")).toBe("white");
    expect(margin.querySelector(".spyglass-compass-letter")).toBeNull();
    expect(margin.querySelector(".spyglass-sea-caption-0")).toBeNull();
    expect(margin.querySelector(".spyglass-latitude")).toBeNull();
    expect(host.contains(root)).toBe(true);
    layer.dispose();
    dispose = undefined;
    expect(host.contains(root)).toBe(false);
    expect(metrics.dispose).toHaveBeenCalled();
  });

  it("lists the files labelled on the selected island under it, removes them as they go, and selects what a focused item names on Enter", () => {
    const { layer, root, state, view } = build(5);
    ({ dispose } = layer);
    state.selected = "island";
    layer.update(view, state, 0);
    const island = root.querySelector(".spyglass-islands > li");
    assert(island);
    const items = [...island.querySelectorAll(".spyglass-island-labels > li")];
    expect(items.map((item) => item.getAttribute("aria-label"))).toEqual([
      "one.ts, file",
      "two.ts, file",
    ]);
    expect(state.labels).toEqual([]);
    const places: LabelPlace[] = [];
    layer.setActivation((place) => places.push(place));
    const [one] = items;
    assert(one);
    one.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "Enter" })
    );
    island.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: " " })
    );
    island.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "a" })
    );
    expect(places).toEqual([
      {
        compositeId: undefined,
        file: data.territories[0]?.files[0],
        regionId: undefined,
        territory: data.territories[0],
      },
      { territory: data.territories[0] },
    ]);
    const before = one;
    assert(before instanceof HTMLElement && island instanceof HTMLElement);
    before.focus();
    expect(document.activeElement).toBe(before);
    state.selected = null;
    layer.update(view, state, 0);
    expect(
      island.querySelectorAll(".spyglass-island-labels > li")
    ).toHaveLength(0);
    expect(root.contains(before)).toBe(false);
    expect(root.contains(island)).toBe(true);
    expect(document.activeElement).toBe(island);
    state.selected = "island";
    layer.update(view, state, 0);
    const again = island.querySelector(".spyglass-island-labels > li");
    expect(again?.getAttribute("aria-label")).toBe("one.ts, file");
    layer.update(view, state, 0);
    expect(island.querySelector(".spyglass-island-labels > li")).toBe(again);
  });

  it("sets the latitude scale in the margin, with a tick and a number for each placed layer", () => {
    const { layer, chrome, state, view } = build(1);
    ({ dispose } = layer);
    state.drawingData = { ...data, packageLayers: { island: 0, other: 0 } };
    layer.update(view, state, 0);
    const scale = chrome.querySelector<HTMLElement>(".spyglass-latitude");
    assert(scale);
    expect(scale).not.toBeNull();
    expect(scale.querySelectorAll("line")).toHaveLength(2);
    expect(scale.querySelector(".spyglass-latitude-label")?.textContent).toBe(
      "FOUNDATION · 0"
    );
    expect(scale.style.opacity).toBe("1");
  });

  const staticStyles = new Set([
    "color",
    "fontFamily",
    "fontStyle",
    "letterSpacing",
    "webkitTextStroke",
  ]);

  const statics = (writes: string[]) =>
    writes.filter((property) => staticStyles.has(property));

  it("writes an element's static styles once, and again only when its ink changes; a still frame writes none", () => {
    const { layer, root, state, view } = build(5);
    ({ dispose } = layer);
    state.selected = "island";
    layer.update(view, state, 0);
    const name = root.querySelector<HTMLElement>(".spyglass-island-name");
    const item = root.querySelector<HTMLElement>(
      ".spyglass-island-labels > li"
    );
    assert(name && item);
    expect(item.style.color).toBe(inks.label);
    const nameWrites = recordStyleWrites(name);
    const itemWrites = recordStyleWrites(item);
    layer.update(view, state, 0);
    expect(itemWrites).toEqual(["opacity", "fontSize", "transform"]);
    expect(statics(nameWrites)).toEqual([]);
    state.selectedFile = "one";
    layer.update(view, state, 0);
    expect(item.style.color).toBe(inks.selection);
    expect(statics(itemWrites)).toEqual([
      "fontFamily",
      "fontStyle",
      "letterSpacing",
      "color",
      "webkitTextStroke",
    ]);
    expect(statics(nameWrites)).toEqual([]);
  });

  it("keeps coordinate cutouts when a placed island name overlaps them", () => {
    const { layer, chrome, state, view, published } = build(2);
    ({ dispose } = layer);
    const target = gridReferences(view, data).find(
      (reference) => reference.edge === "top"
    );
    assert(target);
    const [original] = data.territories;
    assert(original);
    const territory = { ...original, x: target.x, y: target.y + 28 };
    state.drawingData = { ...data, territories: [territory] };
    layer.update(view, state, 0);
    const placed = published.at(-1) ?? [];
    const name = placed.find((label) => label.text === territory.label);
    assert(name);
    expect(name.x - name.width / 2).toBeLessThan(target.x);
    expect(name.x + name.width / 2).toBeGreaterThan(target.x);
    expect(name.y - labelPlaneHeight(name, view)).toBeLessThan(target.y);
    expect(name.y).toBeGreaterThan(target.y);
    const letters = [
      ...chrome.querySelectorAll("mask .spyglass-reference"),
    ].map((element) => element.textContent);
    expect(letters).toContain(target.text);
  });

  it("publishes chrome props only when its view, chart or margin inputs change", () => {
    const { layer, pan, state, view, models } = build(2);
    ({ dispose } = layer);
    layer.update(view, state, 0);
    const [first] = models;
    assert(first);
    const [coordinate] = first.coordinates;
    assert(coordinate);
    const originalX = coordinate.x;
    layer.update(view, state, 1);
    state.selectedFile = "one";
    layer.update(view, state, 2);
    expect(models).toHaveLength(1);
    state.legendHeight = 200;
    layer.update(view, state, 3);
    expect(models).toHaveLength(2);
    pan.x += 10;
    layer.update(view, state, 4);
    expect(models).toHaveLength(3);
    expect(models[2]?.coordinates[0]?.x).not.toBe(originalX);
    expect(first.coordinates[0]?.x).toBe(originalX);
  });

  it("isolates labels from chrome, clears hit boxes and keyboard activation, and restores an unchanged view", () => {
    const { layer, root, published, state, view, chrome } = build(5);
    ({ dispose } = layer);
    state.selected = "island";
    state.selectedFile = "one";
    layer.update(view, state, 0);
    const before = published.at(-1);
    expect(before?.length).toBeGreaterThan(0);
    const item = root.querySelector<HTMLElement>(
      ".spyglass-island-labels > li"
    );
    assert(item);
    item.focus();
    const activate = vi.fn();
    layer.setActivation(activate);
    layer.setVisible?.(false);
    expect(root.hidden).toBe(true);
    expect(root.inert).toBe(true);
    expect(document.activeElement).not.toBe(item);
    expect(published.at(-1)).toEqual([]);
    item.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "Enter" })
    );
    expect(activate).not.toHaveBeenCalled();
    layer.update(view, state, 1);
    expect(published.at(-1)).toEqual([]);
    expect(chrome.querySelector(".spyglass-frame-rule")).not.toBeNull();
    expect(state.selected).toBe("island");
    expect(state.selectedFile).toBe("one");
    layer.setVisible?.(true);
    layer.update(view, state, 2);
    expect(root.hidden).toBe(false);
    expect(root.inert).toBe(false);
    expect(published.at(-1)).toEqual(before);
    item.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "Enter" })
    );
    expect(activate).toHaveBeenCalledOnce();
  });

  it("isolates frame, coordinates, scale and sea captions independently while labels stay hidden", () => {
    const { layer, state, view, chrome } = build(1);
    ({ dispose } = layer);
    state.drawingData = { ...data, packageLayers: { island: 0, other: 0 } };
    layer.setVisible?.(false);
    for (const [id, selector] of [
      ["chart-frame", ".spyglass-frame-rule"],
      ["coordinates", ".spyglass-reference-outline"],
      ["latitude-scale", ".spyglass-latitude"],
      ["sea-caption", ".spyglass-sea-caption-0"],
    ] as const) {
      state.settings = {
        ...state.settings,
        composition: only(id),
      };
      layer.updateAnnotations?.(view, state, 0);
      expect(chrome.querySelector(selector)).not.toBeNull();
      state.settings = {
        ...state.settings,
        composition: only("labels"),
      };
      layer.updateAnnotations?.(view, state, 0);
      expect(chrome.querySelector(selector)).toBeNull();
      state.settings = {
        ...state.settings,
        composition: only(id),
      };
      layer.updateAnnotations?.(view, state, 0);
      expect(chrome.querySelector(selector)).not.toBeNull();
    }
  });

  it("keeps text measurement outside the hidden label tree for independent chrome updates", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const { project, view } = cameraAt(1);
    let actualMetrics: TextMetrics | undefined;
    const readBounds = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        return {
          bottom: 80,
          height: 100,
          left: 0,
          right: 100,
          toJSON: () => ({}),
          top: 0,
          width: this.closest("[hidden]") ? 0 : 100,
          x: 0,
          y: 0,
        };
      });
    try {
      const layer = createLabelsLayer({
        host,
        metrics: (measurementHost) => {
          actualMetrics = createTextMetrics(measurementHost);
          return actualMetrics;
        },
        pixelRatio: () => 1,
        project,
        publish: vi.fn(),
      });
      ({ dispose } = layer);
      const state = createViewState(data, everyLayer);
      layer.setVisible(false);
      const probe = host.querySelector(".spyglass-measure");
      assert(probe && actualMetrics);
      expect(host.querySelector("section")?.hidden).toBe(true);
      expect(probe.closest("[hidden]")).toBeNull();
      expect(
        actualMetrics.measure("new chrome text", {
          face: "SpyglassDisplay",
          letterSpacing: 0,
        })
      ).toBe(1);
      layer.updateAnnotations(view, state, 0);
      layer.setVisible(true);
      expect(
        actualMetrics.measure("new chrome text", {
          face: "SpyglassDisplay",
          letterSpacing: 0,
        })
      ).toBe(1);
      layer.dispose();
      dispose = undefined;
      expect(host.children).toHaveLength(0);
    } finally {
      readBounds.mockRestore();
    }
  });

  it.each([0, (Math.PI * 55) / 180, elevationTilt(readerParams.elevation.min)])(
    "keeps annotation viewport bounds and lettering upright at tilt %s",
    (tilt) => {
      const { layer, models, root, state, view } = build(2, tilt);
      ({ dispose } = layer);
      layer.update(view, state, 0);
      expect(models.at(-1)?.width).toBeCloseTo(viewport.width);
      expect(models.at(-1)?.height).toBeCloseTo(viewport.height);
      const name = root.querySelector<HTMLElement>(".spyglass-island-name");
      expect(name?.hidden).toBe(false);
      expect(name?.style.transform).toContain("scaleY(1)");
    }
  );

  it.each([0, (55 * Math.PI) / 180, elevationTilt(readerParams.elevation.min)])(
    "excludes actual responsive control rectangles at tilt %s and restores visible keyboard targets",
    (tilt) => {
      const { host, layer, published, root, screen, state, view } = build(
        2,
        tilt
      );
      ({ dispose } = layer);
      const shell = document.createElement("main");
      shell.className = "spyglass-shell";
      document.body.append(shell);
      shell.append(host);
      vi.spyOn(host, "getBoundingClientRect").mockReturnValue(
        new DOMRect(100, 200, viewport.width, viewport.height)
      );
      layer.update(view, state, 0);
      const label = published
        .at(-1)
        ?.find((candidate) => candidate.kind === "island");
      assert(label);
      const at = screen(label.x, label.y, label.z);
      const toolbar = document.createElement("nav");
      toolbar.className = "spyglass-app-bar";
      shell.append(toolbar);
      vi.spyOn(toolbar, "getBoundingClientRect").mockReturnValue(
        new DOMRect(100 + at.x - 100, 200 + at.y - 20, 200, 60)
      );
      layer.update(view, state, 0);
      expect(
        published.at(-1)?.some((candidate) => candidate.text === label.text)
      ).toBe(false);
      const name = root.querySelector<HTMLElement>(".spyglass-island-name");
      expect(name?.hidden).toBe(true);
      expect(name?.closest("li")?.getAttribute("tabindex")).toBe("-1");
      toolbar.hidden = true;
      layer.update(view, state, 0);
      expect(
        published.at(-1)?.some((candidate) => candidate.text === label.text)
      ).toBe(true);
      expect(name?.hidden).toBe(false);
      expect(name?.closest("li")?.getAttribute("tabindex")).toBe("0");
    }
  );
});
