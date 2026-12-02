import { useEffect, useState } from "react";
import type { ThreadItem } from "~/components/blocks/thread";
import { readImage } from "~/host/media";

const NO_IMAGES: ReadonlyMap<string, Uint8Array> = new Map();

function imageSources(items: readonly ThreadItem[]): readonly string[] {
  return items.flatMap((item) =>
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
}

export function useThreadImages(
  items: readonly ThreadItem[] | undefined
): ReadonlyMap<string, Uint8Array> {
  const [images, setImages] = useState(NO_IMAGES);
  const wanted = imageSources(items ?? []).join("\n");
  useEffect(() => {
    let current = true;
    const load = async () => {
      const read = await Promise.all(
        wanted
          .split("\n")
          .filter(Boolean)
          .map(async (source) => [source, await readImage(source)] as const)
      );
      if (current) {
        setImages(
          new Map(
            read.flatMap(([source, bytes]) => (bytes ? [[source, bytes]] : []))
          )
        );
      }
    };
    load().catch(() => undefined);
    return () => {
      current = false;
    };
  }, [wanted]);
  return images;
}
