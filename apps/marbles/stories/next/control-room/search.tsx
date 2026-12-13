import type { KeyEvent, ScrollBoxRenderable } from "@opentui/core";
import { useCallback, useRef, useState } from "react";
import { CommandPalette } from "../chrome/command-palette";
import type { Destination } from "./navigation";
import { ResourcePreview } from "./preview";

export function useSearch(initial?: string) {
  const scroll = useRef<ScrollBoxRenderable>(null);
  const [peeking, setPeeking] = useState(Boolean(initial));
  const [query, setQuery] = useState<string | undefined>(initial);
  const [cursor, setCursor] = useState(0);
  const change = useCallback((value?: string) => {
    setPeeking(false);
    setQuery(value);
    setCursor(0);
  }, []);
  const dismiss = useCallback(() => {
    if (peeking) {
      setPeeking(false);
    } else {
      change();
    }
  }, [peeking, change]);
  return {
    change,
    cursor,
    dismiss,
    peeking,
    query,
    scroll,
    setCursor,
    setPeeking,
  };
}

type SearchState = ReturnType<typeof useSearch>;
export function searchKey(
  key: KeyEvent,
  search: SearchState,
  matches: Destination[],
  run: (item: Destination) => void
) {
  const count = matches.length;
  const { name } = key;
  const space = name === "space" || key.sequence === " ";
  if (name === "escape" || (space && search.peeking)) {
    search.dismiss();
  } else if (search.peeking && (name === "pageup" || name === "pagedown")) {
    search.scroll.current?.scrollBy(name === "pageup" ? -1 : 1, "viewport");
  } else if (name === "return") {
    const chosen = matches[search.cursor];
    if (chosen) {
      run(chosen);
    }
  } else if (count && (name === "up" || name === "down")) {
    search.setCursor(
      (search.cursor + (name === "up" ? -1 : 1) + count) % count
    );
  } else {
    return;
  }
  key.preventDefault();
}

function searchHint(width: number, peeking: boolean, previewable: boolean) {
  if (peeking) {
    return width >= 44 ? "↑↓ Browse   Space Back   ↵ Open" : "Space Back";
  }
  if (previewable) {
    return width >= 44 ? "↑↓ Select   Space Peek   ↵ Open" : "Space Peek";
  }
  return width >= 44 ? "↑↓ Select    ↵ Open" : "↵ Open";
}

export function SearchOverlay({
  matches,
  search,
  run,
  width,
  height,
}: {
  matches: Destination[];
  search: SearchState;
  run: (item: Destination) => void;
  width: number;
  height: number;
}) {
  const selected = matches[search.cursor];
  const peeking = search.peeking && !!selected;
  const onQuery = useCallback(
    (value: string) => {
      if (value === search.query) {
        search.setPeeking(false);
        return;
      }
      // Keep the separator in the input so typing the next word continues the query.
      if (selected?.preview && value === `${search.query} `) {
        search.setPeeking(true);
        return;
      }
      search.change(value);
    },
    [search.query, search.setPeeking, search.change, selected?.preview]
  );
  const choose = useCallback(
    (id: string) => {
      const match = matches.find((item) => item.id === id);
      if (match) {
        run(match);
      }
    },
    [matches, run]
  );
  const size = Math.min(66, width);
  const top = height >= 18 ? Math.floor(height / 6) : 0;
  const room = height - top - (height >= 13 ? 7 : 4) - (peeking && top ? 1 : 0);
  const limit = peeking
    ? Math.min(4, Math.max(0, room - 7))
    : Math.min(10, Math.max(1, room));
  const start = Math.max(0, search.cursor - limit + 1);
  const hint = searchHint(size, peeking, !!selected?.preview);
  const status =
    height >= 13
      ? `${hint}   ${matches.length ? search.cursor + 1 : 0}/${matches.length}`
      : undefined;
  const query = search.query ?? "";
  const previewHeight = Math.max(
    3,
    Math.min(
      9,
      room - Math.min(limit, matches.length) + (limit === 0 && status ? 1 : 0)
    )
  );
  return (
    <box
      alignItems="center"
      height="100%"
      left={0}
      paddingTop={top}
      position="absolute"
      top={0}
      width="100%"
      zIndex={30}
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Escape closes the terminal overlay. */}
      <box
        backgroundColor="#060911a0"
        height="100%"
        left={0}
        onMouseDown={search.dismiss}
        position="absolute"
        top={0}
        width="100%"
      />
      <box flexShrink={0} width={size}>
        <CommandPalette
          commands={matches.slice(start, start + limit)}
          highlightedIndex={search.cursor - start}
          onClose={search.dismiss}
          onQuery={onQuery}
          onRun={choose}
          preview={
            peeking &&
            selected && (
              <ResourcePreview
                height={previewHeight}
                item={selected}
                key={selected.id}
                query={query}
                scroll={search.scroll}
                standalone={limit === 0}
              />
            )
          }
          query={peeking ? `${query} ` : query}
          status={status}
          width={size}
        />
      </box>
    </box>
  );
}
