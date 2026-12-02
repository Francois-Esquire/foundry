import { useEffect, useState } from "react";
import type { ThreadItem } from "~/components/blocks/thread";
import { readImage } from "~/host/media";

const MAX_IMAGES = 6;
const NO_IMAGES: ReadonlyMap<string, Uint8Array> = new Map();

function imageSources(items: readonly ThreadItem[]): readonly string[] {
  const sources = items.flatMap((item) =>
    item.type === "thread-tool"
      ? item.blocks.flatMap((block) =>
          block.kind === "media" &&
          block.media === "image" &&
          block.source !== undefined
            ? [block.source]
            : []
        )
      : []
  );
  return [...new Set(sources)].slice(-MAX_IMAGES);
}

export function useThreadImages(
  items: readonly ThreadItem[] | undefined
): ReadonlyMap<string, Uint8Array> {
  const [images, setImages] = useState(NO_IMAGES);
  const wanted = imageSources(items ?? []).join("\n");
  useEffect(() => {
    let current = true;
    const load = async () => {
      const sources = wanted.split("\n").filter(Boolean);
      for (const source of sources) {
        const bytes = await readImage(source);
        if (!current) {
          return;
        }
        setImages((loaded) => {
          const kept = [...loaded].filter(([known]) => sources.includes(known));
          return new Map(bytes ? [...kept, [source, bytes]] : kept);
        });
      }
    };
    load().catch(() => undefined);
    return () => {
      current = false;
    };
  }, [wanted]);
  return images;
}
