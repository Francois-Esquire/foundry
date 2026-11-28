import type { Dialect } from "./dialect";
import { plain } from "./dialect";
import type { Interpolation } from "./interpolate";
import type { Surface } from "./notation";
import type { Prompt, RenderedPrompt } from "./prompt";
import { isPrompt, prompt } from "./prompt";
import type { PromptSource } from "./source";
import { isSource, layered, namesSource, type PromptNames } from "./source";

export interface Tag {
  readonly dialect: Dialect;
  (strings: TemplateStringsArray, ...values: Interpolation[]): RenderedPrompt;
  (text: string): RenderedPrompt;
}

export type ReservedKey =
  | "add"
  | "covers"
  | "has"
  | "remove"
  | "render"
  | "strict"
  | "surface";

export interface PromptsOptions<D extends Record<string, Dialect>> {
  readonly dialects: D;
  readonly sources?: readonly (PromptSource | PromptNames)[];
  readonly strict?: boolean;
  readonly surface?: Surface;
}

export interface AssembleRenderOptions {
  readonly sources?: PromptSource | PromptNames;
  readonly strict?: boolean;
  readonly surface?: Surface;
}

export interface PromptsBase extends PromptSource {
  add(source: PromptSource | PromptNames): this;
  remove(source: PromptSource | PromptNames): boolean;
  render(
    input: Prompt | string,
    dialect?: Dialect,
    options?: AssembleRenderOptions
  ): RenderedPrompt;
  strict: boolean;
  readonly surface: Surface;
}

export type Prompts<D extends Record<string, Dialect>> = PromptsBase & {
  readonly [K in keyof D]: Tag;
};

const RESERVED: ReadonlySet<string> = new Set<ReservedKey>([
  "add",
  "covers",
  "has",
  "remove",
  "render",
  "strict",
  "surface",
]);

export function assemble<D extends Record<string, Dialect>>(
  options: PromptsOptions<D>
): Prompts<D> {
  const layers: PromptSource[] = [];
  const wrapped = new WeakMap<PromptNames, PromptSource[]>();
  const dialects = Object.values(options.dialects);
  const combinedBase = layered(layers);

  const renderWith = (
    authored: Prompt,
    dialect: Dialect,
    override?: AssembleRenderOptions
  ): RenderedPrompt => {
    let extraSource: PromptSource | undefined;
    if (override?.sources !== undefined) {
      extraSource = isSource(override.sources)
        ? override.sources
        : namesSource(override.sources);
    }
    const sources =
      extraSource === undefined
        ? combinedBase
        : layered([combinedBase, extraSource]);
    return authored.render(dialect, {
      siblings: dialects,
      sources,
      strict: override?.strict ?? base.strict,
      surface: override?.surface ?? base.surface,
    });
  };

  const base: PromptsBase = {
    ...combinedBase,
    add(source) {
      if (isSource(source)) {
        layers.push(source);
      } else {
        const adapted = namesSource(source);
        layers.push(adapted);
        const existing = wrapped.get(source);
        if (existing) {
          existing.push(adapted);
        } else {
          wrapped.set(source, [adapted]);
        }
      }
      return this;
    },
    remove(source) {
      let target: PromptSource | undefined;
      if (isSource(source)) {
        target = source;
      } else {
        const existing = wrapped.get(source);
        target = existing?.shift();
        if (existing && existing.length === 0) {
          wrapped.delete(source);
        }
      }
      if (!target) {
        return false;
      }
      const index = layers.indexOf(target);
      if (index === -1) {
        return false;
      }
      layers.splice(index, 1);
      return true;
    },
    render(input, dialect, override) {
      const authored = isPrompt(input) ? input : prompt(input);
      return renderWith(authored, dialect ?? plain, override);
    },
    strict: options.strict ?? false,
    surface: options.surface ?? "message",
  };

  const tag = (dialect: Dialect): Tag => {
    const author = (
      first: TemplateStringsArray | string,
      ...values: Interpolation[]
    ): RenderedPrompt => {
      const authored =
        typeof first === "string" ? prompt(first) : prompt(first, ...values);
      return renderWith(authored, dialect);
    };
    return Object.assign(author, { dialect });
  };

  const tags: Record<string, Tag> = {};
  for (const [key, dialect] of Object.entries(options.dialects)) {
    if (RESERVED.has(key)) {
      throw new Error(
        `"${key}" is reserved on prompts; name the dialect something else.`
      );
    }
    tags[key] = tag(dialect);
  }
  for (const source of options.sources ?? []) {
    base.add(source);
  }
  return Object.assign(base, tags) as Prompts<D>;
}
