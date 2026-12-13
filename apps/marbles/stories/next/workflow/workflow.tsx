import type { ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useCallback, useRef, useState } from "react";
import { Button, ink } from "../control/ink";
import { Composer } from "./composer";
import {
  currentRun,
  previousRun,
  type RunId,
  review,
  verify,
} from "./docs-refresh";
import { RunMap } from "./run-map";
import { StepPath } from "./step-path";
import { StepThread } from "./thread";
import type { DocsDemo } from "./use-docs-refresh";

function decisionVisible(scroll: ScrollBoxRenderable | null) {
  const panel = scroll?.findDescendantById("docs-decision");
  return (
    scroll &&
    panel &&
    panel.height > 0 &&
    panel.y >= scroll.y &&
    panel.y + panel.height <= scroll.y + scroll.height
  );
}

interface WorkflowProps {
  demo: DocsDemo;
  enabled?: boolean;
  exit?: () => void;
  height: number;
  hints?: boolean;
  initial: RunId;
  initialStep?: number;
  width: number;
}

export function Workflow({
  demo,
  initial,
  initialStep,
  exit,
  width,
  height,
  enabled = true,
  hints = true,
}: WorkflowProps) {
  const [id, setId] = useState(initial);
  const [index, setIndex] = useState(initialStep ?? verify);
  const [thread, setThread] = useState(initialStep !== undefined);
  const [diffOpen, setDiff] = useState(false);
  const [toolsOpen, setTools] = useState(false);
  const scroll = useRef<ScrollBoxRenderable>(null);
  const run = id === currentRun ? demo.current : demo.previous;
  const { editing, setEditing, approve, hold, pass } = demo;
  const canSteer = thread && index === verify && !run.passed;
  const open = useCallback(
    (next: number) => {
      setEditing(false);
      setIndex(next);
      setThread(true);
      setDiff(false);
      setTools(false);
    },
    [setEditing]
  );
  const back = useCallback(() => {
    setEditing(false);
    setThread(false);
  }, [setEditing]);
  const goBack = useCallback(() => {
    if (editing) {
      setEditing(false);
    } else if (thread) {
      back();
    } else {
      exit?.();
    }
  }, [editing, thread, back, exit, setEditing]);
  const switchRun = useCallback(() => {
    setId((old) => (old === currentRun ? previousRun : currentRun));
    scroll.current?.scrollTo(0);
  }, []);
  const toggleTools = useCallback(() => setTools((previous) => !previous), []);
  const toggleDiff = useCallback(() => {
    setDiff((previous) => !previous);
    scroll.current?.scrollTo(0);
  }, []);
  function move(by: number) {
    const next = (index + by + run.rows.length) % run.rows.length;
    if (thread) {
      open(next);
    } else {
      setIndex(next);
      scroll.current?.scrollChildIntoView(`docs-step-${next}`);
    }
  }
  function mapKey(name: string) {
    if (name === "up" || name === "down") {
      move(name === "down" ? 1 : -1);
    }
    if (name === "return") {
      open(index);
    }
    if (name === "r" || name === "tab") {
      switchRun();
    }
  }
  function threadKey(name: string) {
    if (name === "left" || name === "right") {
      move(name === "right" ? 1 : -1);
    }
    if (name === "up" || name === "down") {
      scroll.current?.scrollBy(name === "up" ? -1 : 1);
    }
    if (name === "d") {
      toggleDiff();
    }
    if (name === "t") {
      toggleTools();
    }
    if (canSteer && name === "p") {
      pass();
    }
    reviewKey(name);
  }
  function reviewKey(name: string) {
    if (
      index === review &&
      !(run.approved || run.declined) &&
      decisionVisible(scroll.current)
    ) {
      if (name === "1") {
        approve();
      }
      if (name === "2") {
        hold();
      }
    }
  }
  useKeyboard((key) => {
    if (!enabled || key.ctrl || key.meta || key.super) {
      return;
    }
    const { name } = key;
    if (name === "escape") {
      goBack();
      return;
    }
    if (editing) {
      return;
    }
    if (name === "pagedown" || name === "pageup") {
      scroll.current?.scrollBy(name === "pageup" ? -1 : 1, "viewport");
    } else if (!thread) {
      mapKey(name);
    } else if (canSteer && name === "s") {
      key.preventDefault();
      setEditing(true);
    } else {
      threadKey(name);
    }
  });
  const compact = height < 20 || (width < 52 && height < 22);
  const available = Math.max(1, width - 2);
  return (
    <box flexGrow={1} marginTop={height >= 16 ? 1 : 0} minHeight={0}>
      {thread && (
        <StepPath
          back={back}
          compact={compact}
          index={index}
          open={open}
          run={run}
          width={available}
        />
      )}
      <scrollbox
        contentOptions={{ paddingRight: 1 }}
        flexBasis={0}
        flexGrow={1}
        key={thread ? `${id}-${index}` : "map"}
        marginTop={thread && !compact && height >= 26 ? 1 : 0}
        minHeight={0}
        ref={scroll}
        scrollX={false}
        stickyScroll={canSteer && !diffOpen}
        stickyStart="bottom"
        verticalScrollbarOptions={{
          showArrows: false,
          trackOptions: {
            backgroundColor: ink.base,
            foregroundColor: ink.rule,
          },
        }}
        wrapperOptions={{ flexBasis: 0 }}
      >
        {thread ? (
          <StepThread
            approve={approve}
            diffOpen={diffOpen}
            hold={hold}
            index={index}
            open={open}
            run={run}
            toggleDiff={toggleDiff}
            toggleTools={toggleTools}
            toolsOpen={toolsOpen}
          />
        ) : (
          <RunMap
            height={height}
            index={index}
            open={open}
            run={run}
            switchRun={switchRun}
            width={available}
          />
        )}
      </scrollbox>
      {canSteer && <Composer demo={demo} enabled={enabled} width={available} />}
      <RunFooter
        canExit={!!exit}
        compact={compact}
        editing={editing}
        goBack={goBack}
        hints={hints}
        index={index}
        thread={thread}
        width={width}
      />
    </box>
  );
}

function RunFooter({
  thread,
  editing,
  hints,
  width,
  compact,
  goBack,
  canExit,
  index,
}: {
  thread: boolean;
  editing: boolean;
  hints: boolean;
  width: number;
  compact: boolean;
  goBack: () => void;
  canExit: boolean;
  index: number;
}) {
  const narrow = width < 57;
  const mapHint = narrow
    ? "↑↓ Step  ↵ Open  r Run"
    : "↑↓ Select step    ↵ Open thread    r Switch run";
  const label = thread ? "esc Run" : "esc Back";
  return (
    <box
      flexDirection="row"
      height={1}
      justifyContent="space-between"
      marginTop={!compact && thread && index !== review ? 1 : 0}
    >
      {thread || canExit ? (
        <Button
          color={ink.muted}
          label={editing ? "esc Draft" : label}
          run={goBack}
        />
      ) : (
        <text fg={ink.muted}>Work</text>
      )}
      {hints && (
        <text fg={ink.muted} truncate wrapMode="none">
          {thread ? threadHint(index, narrow, editing) : mapHint}
        </text>
      )}
    </box>
  );
}
function threadHint(index: number, narrow: boolean, editing: boolean) {
  if (editing) {
    return "↵ Send";
  }
  const arrows = narrow ? "←→ Step" : "←→ Switch step";
  const detail = ["t Flags", "d Diff", "d Diff  t Tools", "d Diff", ""][index];
  return `${detail}  ${arrows}`;
}
