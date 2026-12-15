import { act, useState } from "react";
import { afterEach, describe, expect, test } from "vitest";
import type { FeedAnswer, FeedAnswerOptions } from "../src/lib/feed/entry";
import type { FeedEntrySnapshot } from "../src/lib/feed/read";
import type { DashboardSnapshot } from "../src/tui/state/dashboard-model";
import { feedKey } from "../src/tui/state/feed-model";
import { useFeed } from "../src/tui/state/use-feed";
import { DashboardView } from "../src/tui/views/dashboard";
import { previewScenarios } from "../stories/fixtures/scenarios";
import { dashboardSnapshot } from "../stories/fixtures/snapshot";
import {
  click,
  ctrlC,
  flush,
  frameWith,
  mount,
  type Rendered,
  unmount,
} from "./helpers/render";

let closed = false;
function close() {
  closed = true;
}

async function openFeed(ui: Rendered) {
  await act(async () => ui.mockInput.pressKey("k", { ctrl: true }));
  await flush(ui);
  await act(async () => ui.mockInput.typeText("feed reader"));
  await flush(ui);
  await act(async () => ui.mockInput.pressEnter());
  await flush(ui);
}

afterEach(unmount);

test("opens Feed reader from Control Room, filters by workspace, and returns with Shift+D", async () => {
  const snapshot: DashboardSnapshot = {
    ...dashboardSnapshot,
    feed: dashboardSnapshot.feed.map((entry) =>
      entry.id === "feed-docs"
        ? { ...entry, workspace: { id: "ws-docs", name: "docs" } }
        : entry
    ),
  };
  const ui = await mount(<DashboardView onClose={close} snapshot={snapshot} />);
  let frame = ui.captureCharFrame();
  expect(frame).toContain("Activity");

  await openFeed(ui);
  frame = await frameWith(ui, "The docs workflow rewrote");
  expect(frame).toContain("› ! Merge the docs update?");
  expect(frame).not.toContain("! Codebase summary");
  for (const label of [
    "Feed · All workspaces",
    "needs input · foundry · 14:33",
    "Codebase summary",
    "Docs updated",
    "Workspace set up: foundry",
    "Needs your input",
    "1 merge",
    "2 hold",
    "Enter read",
    "Ctrl K ? help",
  ]) {
    expect(frame).toContain(label);
  }

  await act(async () => ui.mockInput.pressKey("w"));
  await flush(ui);
  frame = ui.captureCharFrame();
  expect(frame).toContain("Feed · This workspace · foundry");
  expect(frame).toContain("Codebase summary");
  expect(frame).not.toContain("Docs updated");

  await act(async () => ui.mockInput.pressArrow("down"));
  await act(async () => ui.mockInput.pressEnter());
  frame = await frameWith(ui, "Marbles is a local runner");
  expect(frame).toContain("Entry · ↑↓ scroll · Esc entries");
  expect(frame).toContain("↑↓ scroll   Esc entries");
  expect(frame).toContain("media/walkthrough.mp4");

  await act(async () => ui.mockInput.pressKey("D", { shift: true }));
  await flush(ui);
  expect(ui.captureCharFrame()).toContain("3 Runs");
});

test("answers an open question from the feed with a number key", async () => {
  const answers: [string, FeedAnswer][] = [];
  const answer = (id: string, value: FeedAnswer) => {
    answers.push([id, value]);
    return Promise.resolve();
  };
  const ui = await mount(
    <DashboardView
      onAnswer={answer}
      onClose={close}
      snapshot={dashboardSnapshot}
    />
  );
  await openFeed(ui);
  expect(ui.captureCharFrame()).toContain("1-2 answer");
  await act(async () => ui.mockInput.pressKey("2"));
  await flush(ui);
  expect(answers).toEqual([["feed-merge", "hold"]]);
});

test("shows another workspace's question, and answers it only there", async () => {
  const answers: [string, FeedAnswer][] = [];
  const answer = (id: string, value: FeedAnswer) => {
    answers.push([id, value]);
    return Promise.resolve();
  };
  const snapshot: DashboardSnapshot = {
    ...dashboardSnapshot,
    feed: dashboardSnapshot.feed.map((entry) =>
      entry.id === "feed-merge"
        ? {
            ...entry,
            workspace: { id: "ws-docs", name: "docs" },
          }
        : entry
    ),
  };
  const ui = await mount(
    <DashboardView onAnswer={answer} onClose={close} snapshot={snapshot} />
  );
  await openFeed(ui);
  const frame = ui.captureCharFrame();
  expect(frame).toContain("Merge the docs update?");
  expect(frame).not.toContain("1-2 answer");
  await act(async () => ui.mockInput.pressKey("2"));
  await flush(ui);
  expect(answers).toEqual([]);
});

test("a failed answer stays with its entry and clears on the next try", async () => {
  let calls = 0;
  const answer = () => {
    calls += 1;
    return calls === 1
      ? Promise.reject(new Error("Run is gone"))
      : Promise.resolve();
  };
  const ui = await mount(
    <DashboardView
      onAnswer={answer}
      onClose={close}
      snapshot={dashboardSnapshot}
    />
  );
  await openFeed(ui);
  await act(async () => ui.mockInput.pressKey("1"));
  await flush(ui);
  expect(ui.captureCharFrame()).toContain("Run is gone");
  expect(ui.captureCharFrame()).not.toContain("Error: Run is gone");
  await act(async () => ui.mockInput.pressArrow("down"));
  await flush(ui);
  expect(ui.captureCharFrame()).not.toContain("Run is gone");
  await act(async () => ui.mockInput.pressArrow("up"));
  await act(async () => ui.mockInput.pressKey("1"));
  await flush(ui);
  expect(calls).toBe(2);
  expect(ui.captureCharFrame()).not.toContain("Run is gone");
});

test("an approval takes an optional note after the choice", async () => {
  const answers: FeedAnswer[] = [];
  const approval = {
    ...dashboardSnapshot.feed[0],
    id: "feed-release",
    input: {
      choices: ["approve", "reject"],
      mode: "approval" as const,
      status: "open" as const,
    },
    title: "Release v2?",
  } as DashboardSnapshot["feed"][number];
  const answer = (_id: string, value: FeedAnswer) => {
    answers.push(value);
    return Promise.resolve();
  };
  const ui = await mount(
    <DashboardView
      onAnswer={answer}
      onClose={close}
      snapshot={{ ...dashboardSnapshot, feed: [approval] }}
    />
  );
  await openFeed(ui);
  await act(async () => ui.mockInput.pressKey("1"));
  await flush(ui);
  expect(ui.captureCharFrame()).toContain("approve · note");
  expect(answers).toEqual([]);
  await act(async () => ui.mockInput.typeText("ship after the docs land"));
  await act(async () => ui.mockInput.pressEnter());
  await flush(ui);
  expect(answers).toEqual([
    { choice: "approve", note: "ship after the docs land" },
  ]);

  await act(async () => ui.mockInput.pressKey("2"));
  await act(async () => ui.mockInput.pressEscape());
  await act(async () => ui.mockInput.pressKey("2"));
  await act(async () => ui.mockInput.pressEnter());
  await flush(ui);
  expect(answers).toEqual([
    { choice: "approve", note: "ship after the docs land" },
    { choice: "reject" },
  ]);
});

test("types a free-text answer without triggering dashboard keys", async () => {
  const answers: FeedAnswer[] = [];
  const question = {
    ...dashboardSnapshot.feed[0],
    id: "feed-note",
    input: { choices: [], status: "open" as const },
    title: "Anything to add?",
  } as DashboardSnapshot["feed"][number];
  const answer = (_id: string, value: FeedAnswer) => {
    answers.push(value);
    return Promise.resolve();
  };
  const ui = await mount(
    <DashboardView
      onAnswer={answer}
      onClose={close}
      snapshot={{ ...dashboardSnapshot, feed: [question] }}
    />
  );
  await openFeed(ui);
  await act(async () => ui.mockInput.pressKey("a"));
  await flush(ui);
  expect(ui.captureCharFrame()).toContain("Enter send · Esc cancel");
  await act(async () => ui.mockInput.typeText("quite a lot"));
  await act(async () => ui.mockInput.pressEnter());
  await flush(ui);
  expect(answers).toEqual(["quite a lot"]);
  expect(ui.captureCharFrame()).not.toContain("Quit Marbles?");
  expect(closed).toBe(false);
});

type FeedEntry = DashboardSnapshot["feed"][number];

function openQuestion(
  id: string,
  title: string,
  input: FeedEntry["input"] = { choices: [], status: "open" }
): FeedEntry {
  return { ...dashboardSnapshot.feed[0], id, input, title } as FeedEntry;
}

let post: ((entry: FeedEntry) => void) | undefined;

function FeedHost({
  feed,
  onAnswer,
}: {
  readonly feed: readonly FeedEntry[];
  readonly onAnswer: (
    id: string,
    value: FeedAnswer,
    options?: FeedAnswerOptions
  ) => Promise<void>;
}) {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot>({
    ...dashboardSnapshot,
    feed: [...feed],
  });
  post = (entry) =>
    setSnapshot((previous) => ({
      ...previous,
      feed: [entry, ...previous.feed],
    }));
  return (
    <DashboardView onAnswer={onAnswer} onClose={close} snapshot={snapshot} />
  );
}

function recordAnswers() {
  const answers: [string, FeedAnswer, FeedAnswerOptions?][] = [];
  const onAnswer = (
    id: string,
    value: FeedAnswer,
    options?: FeedAnswerOptions
  ) => {
    answers.push(options === undefined ? [id, value] : [id, value, options]);
    return Promise.resolve();
  };
  return { answers, onAnswer };
}

test("a draft stays with its question when a newer question arrives", async () => {
  const { answers, onAnswer } = recordAnswers();
  const first = openQuestion("feed-first", "First question?");
  const ui = await mount(<FeedHost feed={[first]} onAnswer={onAnswer} />);
  await openFeed(ui);
  await act(async () => ui.mockInput.pressKey("a"));
  await act(async () => ui.mockInput.typeText("for the first"));
  await flush(ui);
  await act(async () => post?.(openQuestion("feed-later", "Later question?")));
  await flush(ui);
  expect(ui.captureCharFrame()).toContain("Later question?");
  await act(async () => ui.mockInput.pressEnter());
  await flush(ui);
  expect(answers).toEqual([["feed-first", "for the first"]]);
});

test("an approval choice stays with its question when a newer question arrives", async () => {
  const { answers, onAnswer } = recordAnswers();
  const approval = {
    choices: ["approve", "reject"],
    mode: "approval" as const,
    revision: 0,
    status: "open" as const,
    suspensionId: "susp-first",
  };
  const first = openQuestion("feed-first", "Release v2?", approval);
  const ui = await mount(<FeedHost feed={[first]} onAnswer={onAnswer} />);
  await openFeed(ui);
  await act(async () => ui.mockInput.pressKey("1"));
  await flush(ui);
  await act(async () =>
    post?.(
      openQuestion("feed-later", "Release v3?", {
        ...approval,
        suspensionId: "susp-later",
      })
    )
  );
  await flush(ui);
  await act(async () => ui.mockInput.pressEnter());
  await flush(ui);
  expect(answers).toEqual([
    [
      "feed-first",
      { choice: "approve" },
      { expectedRevision: 0, suspensionId: "susp-first" },
    ],
  ]);
});

test("choosing another entry while typing drops the draft instead of sending it there", async () => {
  const { answers, onAnswer } = recordAnswers();
  const first = openQuestion("feed-first", "First question?");
  const second = openQuestion("feed-second", "Second question?");
  const ui = await mount(
    <FeedHost feed={[first, second]} onAnswer={onAnswer} />
  );
  await openFeed(ui);
  await act(async () => ui.mockInput.pressKey("a"));
  await act(async () => ui.mockInput.typeText("for the first"));
  await flush(ui);
  await click(ui, `feed:${feedKey(second)}`);
  const frame = ui.captureCharFrame();
  expect(frame).not.toContain("for the first");
  expect(frame).not.toContain("Enter send · Esc cancel");
  await act(async () => ui.mockInput.pressKey("a"));
  await act(async () => ui.mockInput.typeText("fresh"));
  await act(async () => ui.mockInput.pressEnter());
  await flush(ui);
  expect(answers).toEqual([["feed-second", "fresh"]]);
});

test("the answer keeps its keys after Keep open on the quit dialog", async () => {
  const { answers, onAnswer } = recordAnswers();
  const question = openQuestion("feed-note", "Anything to add?");
  const ui = await mount(<FeedHost feed={[question]} onAnswer={onAnswer} />);
  await openFeed(ui);
  await act(async () => ui.mockInput.pressKey("a"));
  await act(async () => ui.mockInput.typeText("quite"));
  await flush(ui);
  await ctrlC(ui);
  expect(ui.captureCharFrame()).toContain("Quit Marbles?");
  await click(ui, "dialog:cancel");
  await act(async () => ui.mockInput.typeText(" a lot"));
  await act(async () => ui.mockInput.pressEnter());
  await flush(ui);
  expect(answers).toEqual([["feed-note", "quite a lot"]]);
  expect(closed).toBe(false);
});

test("the Feed list shows the command table's hints, answer included", async () => {
  const { onAnswer } = recordAnswers();
  const question = openQuestion("feed-note", "Anything to add?");
  const ui = await mount(<FeedHost feed={[question]} onAnswer={onAnswer} />, {
    height: 40,
    width: 160,
  });
  await openFeed(ui);
  expect(ui.captureCharFrame()).toContain("Enter read   ↑↓ select   a answer");
});

describe("dashboard scenarios", () => {
  const ignoreClose = () => undefined;

  afterEach(unmount);

  test("every scenario renders at narrow and wide dimensions", async () => {
    for (const scenario of previewScenarios) {
      for (const width of [70, 120]) {
        const [snapshot] = scenario.frames;
        if (!snapshot) {
          throw new Error("Scenario is missing a frame");
        }
        const ui = await mount(
          <DashboardView onClose={ignoreClose} snapshot={snapshot} />,
          { height: 30, width }
        );
        expect(ui.captureCharFrame()).toContain("marbles");
      }
    }
  });
});

describe("feed identity", () => {
  afterEach(unmount);

  const template: FeedEntrySnapshot = (() => {
    const [first] = dashboardSnapshot.feed;
    if (first === undefined) {
      throw new Error("the preview snapshot has a feed entry");
    }
    return first;
  })();

  function entriesFrom(...workspaces: string[]): FeedEntrySnapshot[] {
    return workspaces.map((id) => ({
      ...template,
      id: "same",
      workspace: { id, name: id },
    }));
  }

  let state: ReturnType<typeof useFeed> | undefined;
  let reorder: ((next: FeedEntrySnapshot[]) => void) | undefined;

  function Probe() {
    const [entries, setEntries] = useState(() => entriesFrom("one", "two"));
    reorder = setEntries;
    state = useFeed(entries, "one", () => Promise.resolve());
    return <text>{state.selected?.workspace.id}</text>;
  }

  test("moves between two workspaces' entries of one id, and keeps the one chosen when they reorder", async () => {
    await mount(<Probe />);
    expect(state?.selected?.workspace.id).toBe("one");
    await act(async () => state?.move(1));
    expect(state?.selected?.workspace.id).toBe("two");
    await act(async () => reorder?.(entriesFrom("two", "one")));
    expect(state?.selected?.workspace.id).toBe("two");
    await act(async () => state?.move(1));
    expect(state?.selected?.workspace.id).toBe("one");
  });

  test("keys two workspaces' entries of one id apart, whatever the id holds", () => {
    const [one, two] = entriesFrom("one", "two");
    if (one === undefined || two === undefined) {
      throw new Error("two entries");
    }
    expect(feedKey(one)).not.toBe(feedKey(two));
    expect(feedKey({ ...one, id: 'a","b' })).not.toBe(
      feedKey({ ...one, id: "a", workspace: { id: 'one","a', name: "" } })
    );
  });
});
