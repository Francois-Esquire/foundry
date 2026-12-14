import {
  type Command,
  type CommandContext,
  onFeed,
  workspaceShortcut,
} from "./types";

const CHOICE_KEY = /^[1-9]$/;

function feedList(context: CommandContext): boolean {
  return onFeed(context) && context.feed.focus === "list";
}

function feedReader(context: CommandContext): boolean {
  return onFeed(context) && context.feed.focus === "reader";
}

export const FEED_COMMANDS: readonly Command[] = [
  {
    help: "Select an entry",
    key: "↑ / ↓",
    keys: ["up", "down", "k", "j"],
    label: "↑↓ select",
    run: (dashboard, key) =>
      dashboard.feed.move(key.name === "up" || key.name === "k" ? -1 : 1),
    section: "Feed",
    when: feedList,
  },
  {
    help: "Read the selected entry",
    key: "Enter",
    keys: ["return", "enter", "right", "tab"],
    label: "Enter read",
    priority: true,
    run: (dashboard) => dashboard.feed.read(),
    section: "Feed",
    when: feedList,
  },
  {
    help: "Scroll the entry you are reading",
    key: "↑ / ↓ in an entry",
    label: "↑↓ scroll",
    section: "Feed",
    when: feedReader,
  },
  {
    help: "Back to the entries",
    key: "Esc",
    keys: ["escape", "left", "tab"],
    label: "Esc entries",
    run: (dashboard) => dashboard.feed.browse(),
    section: "Feed",
    when: (context) =>
      feedReader(context) && context.state.room.page === "feed",
  },
  {
    help: "Answer by choice; an approval then takes an optional note",
    key: "1-9",
    keys: (key) => CHOICE_KEY.test(key.sequence),
    label: (context) => `1-${context.feed.answer.choices.length} answer`,
    priority: true,
    run: (dashboard, key) => {
      const choice = dashboard.feed.answer.choices[Number(key.sequence) - 1];
      if (choice !== undefined) {
        dashboard.feed.answer.choose(choice);
      }
    },
    section: "Feed",
    when: (context) =>
      onFeed(context) &&
      context.feed.answer.question !== undefined &&
      context.feed.answer.choices.length > 0,
  },
  {
    help: "Type a free-text answer",
    key: "a",
    keys: ["a"],
    label: "a answer",
    run: (dashboard) => dashboard.feed.answer.start(),
    section: "Feed",
    when: (context) =>
      onFeed(context) &&
      context.feed.answer.question !== undefined &&
      context.feed.answer.choices.length === 0,
  },
  {
    help: "Cycle the Feed workspace filter (Shift+W when hosted)",
    key: "w / Shift+W",
    keys: (key) => workspaceShortcut(key, true),
    label: "W feed scope",
    run: (dashboard) => dashboard.feed.cycleScope(),
    section: "Feed",
    when: (context) =>
      onFeed(context) &&
      context.canSwitchWorkspace &&
      context.feed.scopeCount > 1,
  },
  {
    key: "w in the standalone Feed",
    keys: (key) =>
      workspaceShortcut(key, false) || workspaceShortcut(key, true),
    label: "w feed scope",
    run: (dashboard) => dashboard.feed.cycleScope(),
    section: "Feed",
    when: (context) =>
      onFeed(context) &&
      !context.canSwitchWorkspace &&
      context.feed.scopeCount > 1,
  },
  {
    help: "Show all workspaces",
    key: "x",
    keys: ["x"],
    label: "x all",
    run: (dashboard) => dashboard.feed.resetScope(),
    section: "Feed",
    when: (context) => onFeed(context) && context.feed.scopeCount > 1,
  },
];
