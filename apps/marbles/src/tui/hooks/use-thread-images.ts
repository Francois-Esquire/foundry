import { useEffect, useRef, useState } from "react";
import type { ThreadContent } from "~/components/blocks/thread";
export interface ThreadMedia {
  readonly open: (source: string) => Promise<boolean>;
  readonly readImage: (source: string) => Promise<Uint8Array | undefined>;
}

const MAX_IMAGES = 6;
const NO_IMAGES: ReadonlyMap<string, Uint8Array> = new Map();

function imageSources(content: ThreadContent): readonly string[] {
  const sources = [...content.values()].flatMap((blocks) =>
    blocks.flatMap((block) =>
      block.kind === "media" &&
      block.media === "image" &&
      block.bytes === undefined &&
      block.source !== undefined
        ? [block.source]
        : []
    )
  );
  return [...new Set(sources)].slice(-MAX_IMAGES);
}

export function useThreadImages(
  content: ThreadContent,
  readImage?: ThreadMedia["readImage"]
): ReadonlyMap<string, Uint8Array> {
  const [images, setImages] = useState(NO_IMAGES);
  const read = useRef(new Map<string, Uint8Array | undefined>());
  const wanted = JSON.stringify(imageSources(content));
  useEffect(() => {
    if (!readImage) {
      return;
    }
    const sources: readonly string[] = JSON.parse(wanted);
    const known = read.current;
    let current = true;
    const show = () => {
      setImages(
        new Map(
          sources.flatMap((source) => {
            const bytes = known.get(source);
            return bytes ? [[source, bytes] as const] : [];
          })
        )
      );
    };
    for (const source of [...known.keys()]) {
      if (!sources.includes(source)) {
        known.delete(source);
      }
    }
    show();
    const load = async () => {
      for (const source of sources) {
        if (!known.has(source)) {
          const bytes = await readImage(source);
          if (!current) {
            return;
          }
          known.set(source, bytes);
          show();
        }
      }
    };
    load().catch(() => undefined);
    return () => {
      current = false;
    };
  }, [wanted, readImage]);
  return images;
}
