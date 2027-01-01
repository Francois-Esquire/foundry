import {
  type ProviderSettingAction,
  type ProviderSettingEntry,
  THEME_NAMES,
} from "~/model/settings";
import { PAGES } from "../control-room/pages";
import { logRun } from "../operating-model";
import {
  activeSettingsScope,
  answering,
  type Command,
  type CommandContext,
  onLogs,
  onSettings,
  settingsProviderEntries,
  workspaceShortcut,
  writing,
} from "./types";

function selectedSettingsProvider(
  context: CommandContext
): ProviderSettingEntry | undefined {
  const entries = settingsProviderEntries(context);
  if (entries.length === 0) {
    return undefined;
  }
  const index =
    ((context.state.settingsProvider % entries.length) + entries.length) %
    entries.length;
  return entries[index];
}

function providerActionFor(entry: ProviderSettingEntry): ProviderSettingAction {
  if (entry.kind === "detected") {
    return { kind: "setup-detected" };
  }
  return {
    id: entry.provider.id,
    kind: entry.provider.enabled ? "disable" : "enable",
  };
}

function nextTheme(context: CommandContext, by: number) {
  const { settings } = context;
  if (
    !(
      settings?.change &&
      onSettings(context) &&
      activeSettingsScope(context) === "global"
    )
  ) {
    return;
  }
  const count = THEME_NAMES.length;
  const index = THEME_NAMES.indexOf(settings.current.theme);
  return {
    change: settings.change,
    theme: THEME_NAMES[(index + by + count) % count] ?? settings.current.theme,
  };
}

export const TYPING_COMMANDS: readonly Command[] = [
  {
    help: "Move the prompt to the next live target in the step",
    key: "Tab",
    keys: ["tab"],
    label: "Tab next",
    run: (dashboard) => dashboard.send({ by: 1, type: "prompt-target" }),
    section: "Typing",
    when: (context) =>
      context.state.prompt?.kind === "send" &&
      context.state.prompt.targets.length > 1,
  },
  {
    key: "Enter",
    label: "Enter send",
    section: "Typing",
    when: writing,
  },
  {
    help: "Drop a prompt or an answer without sending it",
    key: "Esc",
    keys: ["escape"],
    label: "Esc cancel",
    run: (dashboard) => {
      if (answering(dashboard)) {
        dashboard.feed.answer.cancel();
      } else {
        dashboard.send({ type: "prompt" });
      }
    },
    section: "Typing",
    when: writing,
  },
  {
    help: "Keep the search",
    key: "Enter in search",
    label: "Enter apply",
    section: "Typing",
    when: (context) => context.state.searching && !writing(context),
  },
  {
    help: "Clear the search",
    key: "Esc in search",
    keys: ["escape"],
    label: "Esc clear",
    run: (dashboard) => dashboard.send({ type: "cancel-search" }),
    section: "Typing",
    when: (context) => context.state.searching && !writing(context),
  },
];

const DIAGNOSTICS_NEXT = PAGES.logs.related;

export const DRAWER_COMMANDS: readonly Command[] = [
  {
    help: "Move on from Diagnostics to Infrastructure, then Agent coverage",
    key: "Tab in Diagnostics",
    keys: ["tab"],
    label: DIAGNOSTICS_NEXT && `Tab ${PAGES[DIAGNOSTICS_NEXT].label}`,
    preventDefault: true,
    run: ({ send }) => {
      if (DIAGNOSTICS_NEXT) {
        send({ page: DIAGNOSTICS_NEXT, type: "room-go" });
      }
    },
    section: "Logs",
    when: (context) => onLogs(context) && DIAGNOSTICS_NEXT !== undefined,
  },
  {
    help: "Select a log line; selecting stops following",
    key: "↑ / ↓ in logs",
    keys: ["up", "down"],
    label: "↑↓ select",
    run: (dashboard, key) =>
      dashboard.send({ by: key.name === "up" ? -1 : 1, type: "log-move" }),
    section: "Logs",
    when: onLogs,
  },
  {
    help: "Open the run the selected line came from",
    key: "Enter in logs",
    keys: ["return", "enter"],
    label: "Enter open run",
    run: (dashboard) => {
      const { log } = dashboard;
      if (log?.runId !== undefined) {
        dashboard.send({ selection: logRun(log, log.runId), type: "inspect" });
      }
    },
    section: "Logs",
    when: (context) => onLogs(context) && context.log?.runId !== undefined,
  },
  {
    help: "Follow new lines, or stop following",
    key: "f in logs",
    keys: ["f"],
    label: (context) =>
      context.state.logs.follow ? "f stop following" : "f follow",
    run: (dashboard) => dashboard.send({ type: "log-follow" }),
    section: "Logs",
    when: onLogs,
  },
  {
    help: "Raise the minimum level: debug, info, warn, error",
    key: "v",
    keys: ["v"],
    label: (context) => `v level ${context.state.logs.level}+`,
    run: (dashboard) => dashboard.send({ type: "log-level" }),
    section: "Logs",
    when: onLogs,
  },
  {
    help: "Show all lines, only runs' lines, or only Marbles' own",
    key: "o",
    keys: ["o"],
    label: (context) => `o source ${context.state.logs.source}`,
    run: (dashboard) => dashboard.send({ type: "log-source" }),
    section: "Logs",
    when: onLogs,
  },
  {
    help: "Search log lines",
    key: "/ in logs",
    keys: ["/"],
    label: "/ search",
    run: (dashboard) => dashboard.send({ open: true, type: "search" }),
    section: "Logs",
    when: onLogs,
  },
  {
    help: "Clear the log filters and follow again",
    key: "x in logs",
    keys: ["x"],
    label: "x clear",
    run: (dashboard) => dashboard.send({ type: "log-clear" }),
    section: "Logs",
    when: onLogs,
  },

  {
    help: "Switch scope, select a provider, and toggle or set it up",
    key: "Tab / [ ] / p in Settings",
    keys: ["tab"],
    label: "Tab scope",
    run: (dashboard) => dashboard.send({ type: "settings-scope" }),
    section: "Settings",
    when: (context) =>
      onSettings(context) &&
      context.settings?.current.workspaceConfig !== undefined,
  },
  {
    help: "Choose the theme; it is saved for every workspace",
    key: "↑ / ↓ or ← / → in Settings",
    keys: ["down", "left", "right", "up"],
    label: "↑↓ theme",
    run: (dashboard, key) => {
      const previous = key.name === "left" || key.name === "up";
      const next = nextTheme(dashboard, previous ? -1 : 1);
      if (next) {
        const { change, theme } = next;
        dashboard.act(() => change({ theme }));
      }
    },
    section: "Settings",
    when: (context) => nextTheme(context, 1) !== undefined,
  },
  {
    key: "[ / ] in Settings",
    keys: ["[", "]"],
    label: "[ ] provider",
    run: (dashboard, key) => {
      const count = settingsProviderEntries(dashboard).length;
      if (count > 1) {
        dashboard.send({
          by: key.name === "[" || key.sequence === "[" ? -1 : 1,
          count,
          type: "settings-provider",
        });
      }
    },
    section: "Settings",
    when: (context) =>
      onSettings(context) &&
      activeSettingsScope(context) === "global" &&
      settingsProviderEntries(context).length > 1,
  },
  {
    key: "p in Settings",
    keys: ["p"],
    label: "p toggle provider",
    run: (dashboard) => {
      const change = dashboard.settings?.change;
      const provider = selectedSettingsProvider(dashboard);
      if (change && provider) {
        dashboard.act(() =>
          change({ providerAction: providerActionFor(provider) })
        );
      }
    },
    section: "Settings",
    when: (context) =>
      onSettings(context) &&
      activeSettingsScope(context) === "global" &&
      context.settings?.change !== undefined &&
      settingsProviderEntries(context).length > 0,
  },
  {
    help: "Sign in or sign out Claude Code for persistent sandboxes",
    key: "l in Settings",
    keys: ["l"],
    label: "l sandbox auth",
    run: (dashboard) => {
      const change = dashboard.settings?.change;
      const provider = selectedSettingsProvider(dashboard);
      if (
        change &&
        provider?.kind === "configured" &&
        provider.provider.plugin === "claude-code"
      ) {
        dashboard.act(() =>
          change({
            providerAction: {
              id: provider.provider.id,
              kind: provider.provider.sandboxSignedIn
                ? "sandbox-logout"
                : "sandbox-login",
            },
          })
        );
      }
    },
    section: "Settings",
    when: (context) => {
      if (
        !(
          onSettings(context) &&
          activeSettingsScope(context) === "global" &&
          context.settings?.change !== undefined
        )
      ) {
        return false;
      }
      const selected = selectedSettingsProvider(context);
      return (
        selected?.kind === "configured" &&
        selected.provider.plugin === "claude-code"
      );
    },
  },
  {
    help: "Toggle the workspace rail",
    key: "Shift+W in Settings",
    keys: (key) => workspaceShortcut(key, true),
    label: "W rail",
    run: (dashboard) => dashboard.toggleRail?.(),
    section: "Settings",
    when: (context) => context.canToggleRail === true && onSettings(context),
  },
];
