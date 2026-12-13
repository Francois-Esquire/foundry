import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { BoxRenderable, KeyEvent } from "@opentui/core";
import {
  createTestRenderer,
  KeyCodes,
  type KeyInput,
  type TestRendererSetup,
} from "@opentui/core/testing";
import { act } from "react";
import { collectStories, type StoryGroup } from "textbook-sh";
import type {
  MarblesStory,
  StoryPlayContext,
  StorySvgOptions,
  StoryViewport,
} from "../../stories/story";
import { mountedReplays, type StoryKey } from "../../stories/views/replay-keys";
import { frameToAnsi, frameToSvg } from "./terminal-capture";

const DEFAULT_SWEEP_VIEWPORT: StoryViewport = { height: 50, width: 170 };
const DEFAULT_PLAY_VIEWPORT: StoryViewport = { height: 34, width: 112 };
const DEFAULT_TIMEOUT_MS = 3000;
const POLL_INTERVAL_MS = 10;
const DEFAULT_SCREENSHOTS_DIR = resolve(
  import.meta.dirname,
  "../../.cache/story-screenshots"
);

declare global {
  interface ImportMeta {
    readonly glob: <T = unknown>(
      pattern: string | readonly string[],
      options?: { readonly eager?: boolean }
    ) => Record<string, T>;
  }
}

const STORY_MODULES = import.meta.glob<Record<string, unknown>>(
  "../../stories/**/*.stories.tsx",
  { eager: true }
);

const KEY_CODE_ALIASES: Readonly<Record<string, KeyInput>> = {
  backspace: "BACKSPACE",
  delete: "DELETE",
  down: "ARROW_DOWN",
  end: "END",
  enter: "RETURN",
  escape: "ESCAPE",
  home: "HOME",
  left: "ARROW_LEFT",
  return: "RETURN",
  right: "ARROW_RIGHT",
  space: " ",
  tab: "TAB",
  up: "ARROW_UP",
};

const SLUG_NON_ALNUM = /[^a-z0-9]+/g;
const SLUG_EDGE_DASH = /^-|-$/g;
const GENERATED_ID_RE = /^story_\d+_/;
const RELATIVE_PREFIX_RE = /^\.\.\/\.\.\//;

interface StoryFilter {
  readonly segment?: string;
  readonly storyId?: string;
  readonly tag?: string;
}

interface LoadedStoryGroup extends Omit<StoryGroup, "stories"> {
  readonly file: string;
  readonly stories: readonly MarblesStory[];
}

interface StoryCatalog {
  readonly files: readonly string[];
  readonly groups: readonly LoadedStoryGroup[];
}

interface SweepResult {
  readonly failures: readonly string[];
  readonly replayedCount: number;
  readonly storyCount: number;
  readonly warnings: readonly string[];
}

interface RunStoryPlayOptions {
  readonly afterMount?: (ctx: StoryPlayContext) => Promise<void>;
  readonly screenshotsDir?: string;
  readonly viewport?: StoryViewport;
}

const SAFE_FILENAME_RE = /[^a-z0-9_-]+/g;

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(SLUG_NON_ALNUM, "-")
    .replace(SLUG_EDGE_DASH, "");
}

function safeStoryFilename(id: string): string {
  return id
    .toLowerCase()
    .replace(SAFE_FILENAME_RE, "-")
    .replace(SLUG_EDGE_DASH, "");
}

function isStoryMeta(
  value: unknown
): value is Omit<StoryGroup, "stories"> & { readonly title: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "title" in value &&
    typeof value.title === "string"
  );
}

function normalizeStoryId(
  groupTitle: string,
  story: MarblesStory,
  usedIds: Set<string>
): string {
  const baseId = GENERATED_ID_RE.test(story.id)
    ? `${slug(groupTitle)}--${slug(story.name)}`
    : story.id;
  if (!usedIds.has(baseId)) {
    usedIds.add(baseId);
    return baseId;
  }
  let index = 2;
  while (usedIds.has(`${baseId}--${index}`)) {
    index += 1;
  }
  const uniqueId = `${baseId}--${index}`;
  usedIds.add(uniqueId);
  return uniqueId;
}

function matchesFilter(
  groupTitle: string,
  file: string,
  story: MarblesStory,
  filter: StoryFilter,
  segmentLower: string
): boolean {
  const label = `${groupTitle} / ${story.name}`.toLowerCase();
  if (
    segmentLower &&
    !label.includes(segmentLower) &&
    !file.toLowerCase().includes(segmentLower)
  ) {
    return false;
  }
  if (filter.tag && !story.tags?.includes(filter.tag)) {
    return false;
  }
  if (filter.storyId && story.id !== filter.storyId) {
    return false;
  }
  return true;
}

export function loadStoryCatalog(filter: StoryFilter = {}): StoryCatalog {
  const segment = (filter.segment ?? process.env.STORY_FILTER ?? "").trim();
  const segmentLower = segment.toLowerCase();
  const entries = Object.entries(STORY_MODULES).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  const files: string[] = [];
  const groups: LoadedStoryGroup[] = [];
  const usedIds = new Set<string>();

  for (const [rawPath, mod] of entries) {
    const file = rawPath.replace(RELATIVE_PREFIX_RE, "");
    files.push(file);
    const meta = mod.default;
    if (!isStoryMeta(meta)) {
      throw new Error(
        `Story file ${file} is missing a default export from defineStories(...)`
      );
    }
    const collected = collectStories(meta, mod);
    const stories: MarblesStory[] = [];
    for (const rawStory of collected.stories) {
      const candidate = rawStory as MarblesStory;
      const id = normalizeStoryId(collected.title, candidate, usedIds);
      const normalized: MarblesStory = { ...candidate, id };
      if (
        matchesFilter(collected.title, file, normalized, filter, segmentLower)
      ) {
        stories.push(normalized);
      }
    }
    if (stories.length > 0) {
      groups.push({
        component: collected.component,
        description: collected.description,
        file,
        stories,
        title: collected.title,
      });
    }
  }

  return { files, groups };
}

async function withReactActEnvironment<T>(fn: () => Promise<T>): Promise<T> {
  const globalEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = globalEnv.IS_REACT_ACT_ENVIRONMENT;
  globalEnv.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    return await fn();
  } finally {
    globalEnv.IS_REACT_ACT_ENVIRONMENT = previous;
  }
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

async function settleReplays(
  ui: TestRendererSetup,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<{
  readonly frame: string;
  readonly replays: ReturnType<typeof mountedReplays>;
}> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await act(async () => {
      await ui.renderOnce();
    });
    const frame = ui.captureCharFrame();
    const replays = mountedReplays();
    const reached = replays.every(
      (replay) => replay.done && frame.includes(replay.shows)
    );
    if (reached || Date.now() > deadline) {
      return { frame, replays };
    }
    await sleepMs(POLL_INTERVAL_MS);
  }
}

async function renderAndVerifyStory(
  ui: TestRendererSetup,
  label: string,
  failures: string[]
): Promise<boolean> {
  if (mountedReplays().length > 0) {
    const { frame, replays } = await settleReplays(ui);
    for (const replay of replays) {
      if (!replay.done) {
        failures.push(`${label}: replay did not finish`);
      } else if (!frame.includes(replay.shows)) {
        failures.push(
          `${label}: frame does not show ${JSON.stringify(replay.shows)}`
        );
      }
    }
    if (frame.trim() === "") {
      failures.push(`${label}: blank frame`);
    }
    return true;
  }
  await act(async () => {
    await ui.renderOnce();
  });
  if (ui.captureCharFrame().trim() === "") {
    failures.push(`${label}: blank frame`);
  }
  return false;
}

async function sweepSingleStory(
  ui: TestRendererSetup,
  canvas: BoxRenderable,
  label: string,
  story: MarblesStory,
  failures: string[]
): Promise<boolean> {
  const { renderer } = ui;
  const beforeListeners = renderer.keyInput.listenerCount("keypress");
  let mounted: Awaited<ReturnType<MarblesStory["render"]>> | undefined;
  let replayed = false;
  try {
    await act(async () => {
      mounted = await story.render(renderer);
      canvas.add(mounted);
    });
    replayed = await renderAndVerifyStory(ui, label, failures);
  } catch (error) {
    failures.push(
      `${label}: ${error instanceof Error ? error.message : String(error)}`
    );
  } finally {
    if (mounted) {
      const target = mounted;
      await act(async () => {
        canvas.remove(target);
        target.destroyRecursively();
      });
    }
    if (mountedReplays().length > 0) {
      failures.push(`${label}: replay stayed mounted`);
    }
    const afterListeners = renderer.keyInput.listenerCount("keypress");
    if (afterListeners !== beforeListeners) {
      failures.push(
        `${label}: leaked ${afterListeners - beforeListeners} keypress listener(s)`
      );
    }
  }
  return replayed;
}

export async function sweepStoryCatalog(
  groups: readonly LoadedStoryGroup[],
  options: { readonly viewport?: StoryViewport } = {}
): Promise<SweepResult> {
  const viewport = options.viewport ?? DEFAULT_SWEEP_VIEWPORT;
  return await withReactActEnvironment(async () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = (...parts: unknown[]) => {
      warnings.push(parts.map(String).join(" "));
    };
    console.error = (...parts: unknown[]) => {
      warnings.push(parts.map(String).join(" "));
    };

    const ui = await createTestRenderer({
      exitOnCtrlC: false,
      height: viewport.height,
      width: viewport.width,
    });
    const { renderer } = ui;
    const canvas = new BoxRenderable(renderer, {
      height: "100%",
      width: "100%",
    });
    renderer.root.add(canvas);

    const failures: string[] = [];
    let storyCount = 0;
    let replayedCount = 0;

    try {
      for (const group of groups) {
        if (group.stories.length === 0) {
          failures.push(`${group.title}: group has no stories`);
          continue;
        }
        for (const story of group.stories) {
          storyCount += 1;
          const replayed = await sweepSingleStory(
            ui,
            canvas,
            `${group.title} / ${story.name}`,
            story,
            failures
          );
          if (replayed) {
            replayedCount += 1;
          }
        }
      }
    } finally {
      await act(async () => {
        renderer.destroy();
      });
      console.warn = originalWarn;
      console.error = originalError;
    }

    return { failures, replayedCount, storyCount, warnings };
  });
}

function dispatchKey(
  ui: TestRendererSetup,
  key: string | StoryKey,
  kittyKeyboard: boolean
): void {
  if (typeof key === "string") {
    const mapped = Object.hasOwn(KEY_CODE_ALIASES, key)
      ? KEY_CODE_ALIASES[key]
      : key;
    if (mapped !== undefined) {
      ui.mockInput.pressKey(mapped);
    }
    return;
  }
  const hasMappedAlias = Object.hasOwn(KEY_CODE_ALIASES, key.name);
  const mapped: KeyInput = hasMappedAlias
    ? (KEY_CODE_ALIASES[key.name] as KeyInput)
    : key.name;
  const canUseMockInput =
    kittyKeyboard ||
    hasMappedAlias ||
    Object.hasOwn(KeyCodes, key.name) ||
    key.name.length === 1;
  if (canUseMockInput && !(key.ctrl && mapped === "RETURN" && !kittyKeyboard)) {
    ui.mockInput.pressKey(mapped, {
      ctrl: key.ctrl,
      shift: key.shift,
    });
    return;
  }
  const sequence = key.sequence ?? key.name;
  ui.renderer.keyInput.emit(
    "keypress",
    new KeyEvent({
      ctrl: key.ctrl ?? false,
      eventType: "press",
      meta: false,
      name: key.name,
      number: false,
      option: false,
      raw: sequence,
      sequence,
      shift: key.shift ?? false,
      source: "raw",
    })
  );
}

async function flushRender(ui: TestRendererSetup): Promise<string> {
  await act(async () => {
    await ui.renderOnce();
  });
  await act(async () => {
    await ui.renderOnce();
  });
  return ui.captureCharFrame();
}

function createPlayContext(
  ui: TestRendererSetup,
  story: MarblesStory,
  kittyKeyboard: boolean,
  writeScreenshots: boolean,
  screenshotsDir: string
): StoryPlayContext {
  const settle = async (): Promise<string> => {
    if (mountedReplays().length > 0) {
      const { frame, replays } = await settleReplays(ui);
      for (const replay of replays) {
        if (!replay.done) {
          throw new Error(`Story ${story.id}: replay did not finish`);
        }
        if (!frame.includes(replay.shows)) {
          throw new Error(
            `Story ${story.id}: replay frame did not show ${JSON.stringify(replay.shows)}\n${frame}`
          );
        }
      }
      return frame;
    }
    return await flushRender(ui);
  };

  const waitFor = async (
    check: (frame: string) => boolean,
    description: string,
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): Promise<string> => {
    const deadline = Date.now() + timeoutMs;
    let lastFrame = "";
    for (;;) {
      lastFrame = await flushRender(ui);
      if (check(lastFrame)) {
        return lastFrame;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for ${description} in story ${story.id}.\nLast frame:\n${lastFrame}`
        );
      }
      await sleepMs(POLL_INTERVAL_MS);
    }
  };

  const ctx: StoryPlayContext = {
    ansi: () => frameToAnsi(ui.captureSpans()),
    frame: () => ui.captureCharFrame(),
    async keys(...sequence) {
      for (const key of sequence) {
        await ctx.press(key);
      }
    },
    async press(key) {
      await act(async () => {
        dispatchKey(ui, key, kittyKeyboard);
      });
      await flushRender(ui);
    },
    async resize(width, height) {
      await act(async () => {
        ui.resize(width, height);
      });
      await flushRender(ui);
    },
    see: (text, timeoutMs) =>
      waitFor(
        (frame) => frame.includes(text),
        `frame to include ${JSON.stringify(text)}`,
        timeoutMs
      ),
    settle,
    async snapshot(label) {
      await flushRender(ui);
      const title = label ? `${story.name} — ${label}` : story.name;
      const svg = frameToSvg(ui.captureSpans(), { title });
      if (writeScreenshots) {
        await mkdir(screenshotsDir, { recursive: true });
        const suffix = label ? `-${slug(label)}` : "";
        const filePath = resolve(
          screenshotsDir,
          `${safeStoryFilename(story.id)}${suffix}.svg`
        );
        await writeFile(filePath, svg, "utf8");
      }
      return svg;
    },
    spans: () => ui.captureSpans(),
    storyId: story.id,
    svg: (svgOptions?: StorySvgOptions) =>
      frameToSvg(ui.captureSpans(), svgOptions),
    async type(text) {
      await act(async () => {
        await ui.mockInput.typeText(text);
      });
      await flushRender(ui);
    },
    waitFor,
  };

  return ctx;
}

export async function runStoryPlay(
  story: MarblesStory,
  options: RunStoryPlayOptions = {}
): Promise<void> {
  const viewport = options.viewport ?? story.viewport ?? DEFAULT_PLAY_VIEWPORT;
  const kittyKeyboard = story.kittyKeyboard ?? true;
  const writeScreenshots =
    Boolean(options.screenshotsDir) || process.env.STORY_SCREENSHOTS === "1";
  const screenshotsDir = options.screenshotsDir ?? DEFAULT_SCREENSHOTS_DIR;

  await withReactActEnvironment(async () => {
    const ui = await createTestRenderer({
      exitOnCtrlC: false,
      height: viewport.height,
      kittyKeyboard,
      width: viewport.width,
    });
    const { renderer } = ui;
    const canvas = new BoxRenderable(renderer, {
      height: "100%",
      width: "100%",
    });
    renderer.root.add(canvas);
    const initialListeners = renderer.keyInput.listenerCount("keypress");
    const ctx = createPlayContext(
      ui,
      story,
      kittyKeyboard,
      writeScreenshots,
      screenshotsDir
    );
    let mounted: Awaited<ReturnType<MarblesStory["render"]>> | undefined;
    let leftoverReplays = 0;
    let afterListeners = initialListeners;

    try {
      await act(async () => {
        mounted = await story.render(renderer);
        canvas.add(mounted);
      });
      await ctx.settle();
      if (story.play) {
        await story.play(ctx);
      }
      if (options.afterMount) {
        await options.afterMount(ctx);
      }
    } finally {
      if (mounted) {
        const target = mounted;
        await act(async () => {
          canvas.remove(target);
          target.destroyRecursively();
        });
      }
      leftoverReplays = mountedReplays().length;
      afterListeners = renderer.keyInput.listenerCount("keypress");
      await act(async () => {
        renderer.destroy();
      });
    }

    if (leftoverReplays > 0) {
      throw new Error(
        `Story ${story.id}: ${leftoverReplays} replay(s) stayed mounted after unmount`
      );
    }
    if (afterListeners !== initialListeners) {
      throw new Error(
        `Story ${story.id}: leaked ${afterListeners - initialListeners} keypress listener(s)`
      );
    }
  });
}
