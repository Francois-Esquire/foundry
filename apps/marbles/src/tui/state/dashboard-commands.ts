import { DRAWER_COMMANDS, TYPING_COMMANDS } from "./commands/drawer";
import { FEED_COMMANDS } from "./commands/feed";
import {
  HELP_COMMANDS,
  NAVIGATION_COMMANDS,
  PICKER_COMMANDS,
} from "./commands/navigation";
import {
  ROOM_COMMANDS,
  ROOM_ESCAPE_COMMANDS,
  ROOM_GLOBAL_COMMANDS,
  ROOM_MENU_COMMANDS,
} from "./commands/room";
import { RUN_COMMANDS } from "./commands/run";
import {
  answering,
  type Binding,
  type Capability,
  type Command,
  type CommandContext,
  type HintItem,
  isBinding,
  type KeyPress,
  SECTIONS,
  type Section,
} from "./commands/types";
import { paneOf } from "./dashboard-state";
import { inputVerb, promptTarget, type RunPrompt } from "./run-actions";

const COMMANDS: readonly Command[] = [
  ...ROOM_MENU_COMMANDS,
  ...TYPING_COMMANDS,
  ...HELP_COMMANDS,
  ...ROOM_GLOBAL_COMMANDS,
  ...DRAWER_COMMANDS,
  ...PICKER_COMMANDS,
  ...ROOM_COMMANDS,
  ...FEED_COMMANDS,
  ...RUN_COMMANDS,
  ...ROOM_ESCAPE_COMMANDS,
  ...NAVIGATION_COMMANDS,
];

function takes(command: Binding, key: KeyPress): boolean {
  const modified = Boolean(key.ctrl || key.meta || key.super);
  if (modified && !command.allowModified) {
    return false;
  }
  const { keys } = command;
  if (typeof keys === "function") {
    return keys(key);
  }
  return keys.includes(key.name) || keys.includes(key.sequence);
}

export function commandFor(
  key: KeyPress,
  context: CommandContext
): Binding | undefined {
  return COMMANDS.filter(isBinding).find(
    (command) => takes(command, key) && command.when(context)
  );
}

function labels(context: CommandContext, lasting: boolean): HintItem[] {
  return COMMANDS.flatMap((command) => {
    const { label } = command;
    if (label === undefined || Boolean(command.lasting) !== lasting) {
      return [];
    }
    if (!command.when?.(context)) {
      return [];
    }
    const text = typeof label === "string" ? label : label(context);
    if (!text) {
      return [];
    }
    const priority =
      typeof command.priority === "function"
        ? command.priority(context)
        : command.priority;
    return [{ label: text, priority }];
  });
}

function promptName(prompt: RunPrompt): string {
  if (prompt.kind === "resume") {
    return "resume";
  }
  if (prompt.chosen === undefined) {
    return "select target";
  }
  const verb = inputVerb(promptTarget(prompt));
  return prompt.targets.length > 1
    ? `${verb} ${String(prompt.chosen + 1)}/${String(prompt.targets.length)}`
    : verb;
}

function focusName(context: CommandContext): string {
  const { feed, resolved, state } = context;
  if (state.prompt) {
    return promptName(state.prompt);
  }
  if (answering(context)) {
    return feed.answer.choosing
      ? `${feed.answer.choosing} · note optional`
      : "answer";
  }
  if (state.searching) {
    return "Type to search";
  }
  if (state.picker !== undefined) {
    return "workspaces";
  }
  if (state.drawer) {
    return state.drawer;
  }
  if (state.view === "feed") {
    return feed.focus === "reader" ? "reader" : "entries";
  }
  if (state.view === "providers") {
    return context.providerUsage?.subTab === "prices" ? "prices" : "accounts";
  }
  if (state.breakdown) {
    return "usage";
  }
  if (state.inspecting && resolved.kind === "activity") {
    return "activity";
  }
  return paneOf(state);
}

export function footer(context: CommandContext): {
  readonly hints: {
    readonly actions: readonly HintItem[];
    readonly focus: string;
  };
  readonly lasting: string;
} {
  return {
    hints: { actions: labels(context, false), focus: focusName(context) },
    lasting: labels(context, true)
      .map(({ label }) => label)
      .join(" · "),
  };
}

export function helpSections(
  capabilities: readonly Capability[] = []
): readonly {
  readonly title: Section;
  readonly items: readonly { readonly key: string; readonly value: string }[];
}[] {
  const offered = (command: Command) =>
    command.requires === undefined || capabilities.includes(command.requires);
  return SECTIONS.flatMap((title) => {
    const items = COMMANDS.flatMap((command) =>
      command.section === title && command.help && offered(command)
        ? [{ key: command.key, value: command.help }]
        : []
    );
    return items.length > 0 ? [{ items, title }] : [];
  });
}
