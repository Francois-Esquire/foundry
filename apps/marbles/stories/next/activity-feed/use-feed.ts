import type { ScrollBoxRenderable } from "@opentui/core";
import { useBlur, useFocus, useKeyboard } from "@opentui/react";
import { useCallback, useRef, useState } from "react";
import {
  adjacentFilter,
  type Entry,
  type Filter,
  filters,
  visibleEntries,
} from "./feed";
import { incoming, sample } from "./sample";

const decisions = new Map([
  ["Approve once", "Approved once"],
  ["Decline", "Declined"],
]);

const initial = new Set(sample.slice(0, 5).map((item) => item.id));

function choicesVisible(scroll: ScrollBoxRenderable | null, id: string) {
  const choices = scroll?.findDescendantById(`choices-${id}`);
  return (
    scroll &&
    choices &&
    choices.height > 0 &&
    choices.y >= scroll.y &&
    choices.y + choices.height <= scroll.y + scroll.height
  );
}
export function useFeed(
  active: boolean,
  scope: Entry["workspace"] | "all" = "all",
  initiallyExpanded: string[] = []
) {
  const scroll = useRef<ScrollBoxRenderable>(null);
  const [filter, setFilter] = useState<Filter>("All");
  const [items, setItems] = useState(sample);
  const [selected, setSelected] = useState<string>();
  const [expanded, setExpanded] = useState(() => new Set(initiallyExpanded));
  const [unread, setUnread] = useState(initial);
  const [since, setSince] = useState(initial);
  const [focused, setFocused] = useState(true);
  const [queued, setQueued] = useState<Entry[]>([]);
  const matches = (entry: Entry) =>
    scope === "all" || entry.workspace === scope;
  const scoped = items.filter(matches);
  const pending = queued.filter(matches);
  const ids = new Set(scoped.map((item) => item.id));
  const entries = visibleEntries(scoped, filter);
  const index = entries.findIndex((item) => item.id === selected);
  const current = entries[index];
  useBlur(() => setFocused(false));
  useFocus(() => {
    setFocused(true);
  });
  function read() {
    setUnread(unread.difference(ids));
    setSince(since.difference(ids));
  }
  const focus = useCallback((id: string) => {
    setSelected(id);
    setUnread((previous) => {
      const next = new Set(previous);
      next.delete(id);
      return next;
    });
    scroll.current?.scrollChildIntoView(id);
  }, []);
  const toggle = useCallback(
    (id: string) => {
      focus(id);
      setExpanded((previous) => {
        const next = new Set(previous);
        if (!next.delete(id)) {
          next.add(id);
        }
        return next;
      });
    },
    [focus]
  );
  const change = useCallback((name: string) => {
    const next = filters.find((value) => value === name);
    if (next) {
      setFilter(next);
      setSelected(undefined);
      scroll.current?.scrollTo(0);
    }
  }, []);
  function latest() {
    if (pending.length) {
      const added = pending.map((item) => item.id);
      setItems([...pending.reverse(), ...items]);
      setQueued(queued.filter((item) => !matches(item)));
      setUnread(new Set([...unread, ...added]));
      setSince(new Set([...since.difference(ids), ...added]));
    }
    change("All");
  }
  function simulate() {
    const next = incoming.find(
      (item) => matches(item) && !ids.has(item.id) && !queued.includes(item)
    );
    if (next) {
      setQueued([...queued, next]);
    }
  }
  const minute = 30 + queued.length + items.length - sample.length;
  const reply = useCallback(
    (item: Entry, answer: string) => {
      const response = {
        ...item,
        response: `${decisions.get(answer) ?? answer} · 14:${minute}`,
      };
      setItems((previous) => [
        response,
        ...previous.filter((entry) => entry.id !== item.id),
      ]);
      focus(item.id);
    },
    [focus, minute]
  );
  function move(position: number) {
    const item = entries[Math.min(entries.length - 1, Math.max(0, position))];
    if (item) {
      focus(item.id);
    }
  }
  useKeyboard((key) => {
    if (!(active && focused) || key.ctrl || key.meta) {
      return;
    }
    switch (key.name) {
      case "left":
        change(adjacentFilter(filter, -1));
        break;
      case "right":
        change(adjacentFilter(filter, 1));
        break;
      case "down":
        move(index + 1);
        break;
      case "up":
        move(index - 1);
        break;
      case "pageup":
        scroll.current?.scrollBy(-1, "viewport");
        break;
      case "pagedown":
        scroll.current?.scrollBy(1, "viewport");
        break;
      case "home":
        move(0);
        break;
      case "end":
        move(entries.length - 1);
        break;
      case "return":
        if (current) {
          toggle(current.id);
        } else if (entries[0]) {
          toggle(entries[0].id);
        }
        break;
      case "1":
      case "2":
        if (
          current?.choices &&
          !current.response &&
          expanded.has(current.id) &&
          choicesVisible(scroll.current, current.id)
        ) {
          reply(current, current.choices[key.name === "1" ? 0 : 1]);
        }
        break;
      case "n":
        simulate();
        break;
      case "g":
        latest();
        break;
      case "m":
        read();
        break;
      default:
        break;
    }
  });

  return {
    items,
    props: {
      entries,
      expanded,
      filter,
      focused,
      onFilter: change,
      onLatest: latest,
      onRead: read,
      onReply: reply,
      onToggle: toggle,
      pending: pending.length,
      scroll,
      selected,
      since,
      unread: unread.intersection(ids),
    },
  };
}
