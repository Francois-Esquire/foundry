import type { CapturedFrame, CliRenderer, Renderable } from "@opentui/core";
import { type PropDef, type Story, story } from "textbook-sh";
import type { StoryKey } from "./views/replay-keys";

export interface StoryViewport {
  readonly height: number;
  readonly width: number;
}

export interface StorySvgOptions {
  readonly cellHeight?: number;
  readonly cellWidth?: number;
  readonly fontSize?: number;
  readonly padding?: number;
  readonly title?: string;
}

export interface StoryPlayContext {
  ansi(): string;
  frame(): string;
  keys(...keys: (string | StoryKey)[]): Promise<void>;
  press(key: string | StoryKey): Promise<void>;
  resize(width: number, height: number): Promise<void>;
  see(text: string, timeoutMs?: number): Promise<string>;
  settle(): Promise<string>;
  snapshot(label?: string): Promise<string>;
  spans(): CapturedFrame;
  readonly storyId: string;
  svg(options?: StorySvgOptions): string;
  type(text: string): Promise<void>;
  waitFor(
    check: (frame: string) => boolean,
    description: string,
    timeoutMs?: number
  ): Promise<string>;
}

export interface MarblesStory extends Story {
  readonly kittyKeyboard?: boolean;
  readonly play?: (ctx: StoryPlayContext) => Promise<void>;
  readonly tags?: readonly string[];
  readonly viewport?: StoryViewport;
}

interface MarblesStoryConfig {
  readonly description?: string;
  readonly kittyKeyboard?: boolean;
  readonly name: string;
  readonly play?: (ctx: StoryPlayContext) => Promise<void>;
  readonly props?: Record<string, PropDef>;
  readonly render: (renderer: CliRenderer) => Renderable | Promise<Renderable>;
  readonly tags?: readonly string[];
  readonly viewport?: StoryViewport;
}

export function defineStory(config: MarblesStoryConfig): MarblesStory {
  const base = story({
    description: config.description,
    name: config.name,
    props: config.props,
    render: config.render,
  });
  const extras: Partial<MarblesStory> = {};
  if (config.viewport !== undefined) {
    Object.assign(extras, { viewport: config.viewport });
  }
  if (config.tags !== undefined) {
    Object.assign(extras, { tags: config.tags });
  }
  if (config.kittyKeyboard !== undefined) {
    Object.assign(extras, { kittyKeyboard: config.kittyKeyboard });
  }
  if (config.play !== undefined) {
    Object.assign(extras, { play: config.play });
  }
  return Object.assign(base, extras);
}
