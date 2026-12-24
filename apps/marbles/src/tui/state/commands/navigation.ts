import type { BrowserPane } from "../dashboard-state";
import { runWizardContext } from "../wizard";
import {
  type Command,
  capturesKeys,
  goesHome,
  inBreakdown,
  inDetails,
  inFacts,
  inList,
  inMenu,
  inspectingRun,
  isBrowsingList,
  onDashboard,
  onPicker,
  openDiagnostics,
  workspaceShortcut,
  writing,
} from "./types";

const PANE_KEYS: Readonly<Record<"1" | "2" | "3", BrowserPane>> = {
  1: "trigger",
  2: "definition",
  3: "run",
};

function isPaneKey(name: string): name is keyof typeof PANE_KEYS {
  return Object.hasOwn(PANE_KEYS, name);
}

export const HELP_COMMANDS: readonly Command[] = [
  {
    help: "Close keyboard help",
    key: "Esc / ? in help",
    keys: ["escape", "?"],
    label: "Esc close help",
    run: (dashboard) => dashboard.send({ open: false, type: "help" }),
    section: "Anywhere",
    when: (context) => context.state.help && !writing(context),
  },
  {
    help: "Ask the Wizard; from a failed or blocked run it starts with that run",
    key: "Shift+W",
    keys: (key) => workspaceShortcut(key, true),
    label: "W wizard",
    requires: "wizard",
    run: (dashboard) => {
      dashboard.send({ open: false, type: "help" });
      const run = dashboard.state.inspecting
        ? runWizardContext(dashboard.resolved, dashboard.snapshotWorkspaceId)
        : undefined;
      dashboard.wizard?.({ trigger: "help", ...(run ? { run } : {}) });
    },
    section: "Wizard",
    when: (context) =>
      context.state.help && context.wizard !== undefined && !writing(context),
  },
];

export const PICKER_COMMANDS: readonly Command[] = [
  {
    help: "Select a workspace in the picker",
    key: "↑ / ↓",
    keys: ["up", "down"],
    label: "↑↓ select",
    run: (dashboard, key) =>
      dashboard.send({
        by: key.name === "up" ? -1 : 1,
        ids: dashboard.workspaces.ids,
        type: "picker-move",
      }),
    section: "Workspaces",
    when: onPicker,
  },
  {
    help: "Switch to the selected workspace",
    key: "Enter",
    keys: ["return", "enter"],
    label: "Enter switch",
    run: (dashboard) => {
      if (dashboard.state.picker !== undefined) {
        dashboard.chooseWorkspace(dashboard.state.picker);
      }
    },
    section: "Workspaces",
    when: onPicker,
  },
  {
    help: "Close the workspace picker",
    key: "Esc / w",
    keys: (key) => key.name === "escape" || workspaceShortcut(key, false),
    label: "Esc close",
    run: (dashboard) => dashboard.send({ type: "picker" }),
    section: "Workspaces",
    when: onPicker,
  },
];

export const NAVIGATION_COMMANDS: readonly Command[] = [
  {
    help: "Open Diagnostics",
    key: "d",
    keys: ["d"],
    run: openDiagnostics,
    section: "Anywhere",
    when: (context) => !capturesKeys(context),
  },
  {
    help: "Return to the Dashboard; clicking marbles does too",
    key: "h",
    keys: ["h"],
    run: (dashboard) => dashboard.send({ type: "home" }),
    section: "Anywhere",
    when: goesHome,
  },

  {
    key: "↑ / ↓ in usage",
    label: "↑↓ scroll",
    section: "Dashboard",
    when: inBreakdown,
  },
  {
    help: "Close the run usage breakdown",
    key: "u in run usage",
    keys: ["u"],
    label: "u close",
    run: (dashboard) => dashboard.send({ type: "room-back" }),
    section: "Dashboard",
    when: inBreakdown,
  },

  {
    help: "Open triggers, definitions, or Runs",
    key: "1 / 2 / 3",
    keys: (key) => isPaneKey(key.name),
    run: (dashboard, key) => {
      if (isPaneKey(key.name)) {
        dashboard.send({ pane: PANE_KEYS[key.name], type: "focus" });
      }
    },
    section: "Dashboard",
    when: (context) => onDashboard(context) || isBrowsingList(context),
  },
  {
    help: "Open definitions in Catalog",
    key: "m",
    keys: ["m"],
    run: (dashboard) => dashboard.send({ pane: "definition", type: "focus" }),
    section: "Dashboard",
    when: onDashboard,
  },
  {
    help: "Open details",
    key: "Enter",
    keys: ["return", "enter"],
    label: "Enter details",
    run: (dashboard) => dashboard.send({ type: "inspect" }),
    section: "Dashboard",
    when: (context) => inList(context),
  },
  {
    help: "Select rows in Catalog",
    key: "↑ / ↓",
    keys: ["up", "down"],
    label: "↑↓ select",
    run: (dashboard, key) =>
      dashboard.send({ by: key.name === "up" ? -1 : 1, type: "move" }),
    section: "Dashboard",
    when: (context) => inList(context),
  },
  {
    key: "← / → in details",
    keys: ["left", "right"],
    label: "←→ tabs",
    run: (dashboard, key) =>
      dashboard.send({ by: key.name === "left" ? -1 : 1, type: "cycle-tab" }),
    section: "Dashboard",
    when: (context) =>
      inspectingRun(context) &&
      context.room.workflow === undefined &&
      !inFacts(context),
  },
  {
    key: "↑ / ↓",
    label: (context) =>
      inspectingRun(context, ["input", "output"]) ? "↑↓ browse" : "↑↓ scroll",
    section: "Dashboard",
    when: (context) =>
      inDetails(context) &&
      context.room.workflow === undefined &&
      !inFacts(context),
  },
  {
    help: "Scroll the whole of details in short terminals",
    key: "PgUp / PgDn",
    section: "Dashboard",
    when: inDetails,
  },
  {
    help: "Toggle the selected JSON node",
    key: "Space",
    label: "Space fold JSON",
    section: "Dashboard",
    when: (context) => inspectingRun(context, ["input", "output"]),
  },
  {
    help: "Toggle following new logs; scrolling pauses follow",
    key: "f in logs",
    label: "f follow",
    section: "Dashboard",
    when: (context) => inspectingRun(context, ["logs"]),
  },
  {
    help: "Search the focused Catalog list",
    key: "/",
    keys: ["/"],
    label: "/ search",
    run: (dashboard) => dashboard.send({ open: true, type: "search" }),
    section: "Dashboard",
    when: (context) => inList(context),
  },

  {
    help: "Show every workspace's runs and triggers, or this workspace's again; another workspace's are shown, not controlled",
    key: "g",
    keys: ["g"],
    label: (context) => {
      if (context.room.browsing || context.room.workflow || inFacts(context)) {
        return;
      }
      return context.workspaces.everywhere
        ? "g this workspace"
        : "g all workspaces";
    },
    run: (dashboard) => dashboard.toggleWorkspaces(),
    section: "Dashboard",
    when: (context) =>
      (onDashboard(context) || isBrowsingList(context)) &&
      (context.workspaces.others || context.workspaces.everywhere),
  },

  {
    key: "j / k / ↑ / ↓",
    keys: ["j", "k", "up", "down"],
    label: "↑/↓ account",
    run: (dashboard, key) =>
      dashboard.providerUsage?.move(
        key.name === "k" || key.name === "up" ? -1 : 1
      ),
    section: "Dashboard",
    when: (context) =>
      context.state.view === "providers" &&
      context.state.drawer === undefined &&
      context.state.picker === undefined &&
      !capturesKeys(context) &&
      context.providerUsage?.subTab === "accounts",
  },
  {
    help: "Switch between Accounts & Limits and Model Prices in Providers",
    key: "Tab / [ / ] in providers",
    keys: ["tab", "[", "]"],
    label: "Tab prices",
    run: (dashboard) => dashboard.providerUsage?.toggleSubTab(),
    section: "Dashboard",
    when: (context) =>
      context.state.view === "providers" &&
      context.state.drawer === undefined &&
      context.state.picker === undefined &&
      !capturesKeys(context),
  },
  {
    help: "Query fresh limits from configured providers in Providers",
    key: "r in providers",
    keys: ["r"],
    label: "r refresh",
    run: (dashboard) => dashboard.providerUsage?.refresh(true),
    section: "Dashboard",
    when: (context) =>
      context.state.view === "providers" &&
      context.state.drawer === undefined &&
      context.state.picker === undefined &&
      !capturesKeys(context),
  },

  {
    help: "Show this help",
    key: "?",
    keys: ["?"],
    label: "? help",
    lasting: true,
    run: (dashboard) => dashboard.send({ open: true, type: "help" }),
    section: "Anywhere",
    when: (context) => onPicker(context) || !capturesKeys(context),
  },
  {
    help: "Ask to quit; Ctrl+C again quits",
    key: "q / Ctrl+C",
    keys: ["q"],
    label: "q / Ctrl+C quit",
    lasting: true,
    run: (dashboard) => dashboard.quit(),
    section: "Anywhere",
    when: (context) =>
      !(inMenu(context) || writing(context) || context.state.searching),
  },
  {
    key: "Ctrl+C",
    label: "Ctrl+C quit",
    lasting: true,
    section: "Anywhere",
    when: (context) =>
      inMenu(context) || writing(context) || context.state.searching,
  },

  {
    help: "Move focus / submit arguments",
    key: "Tab / Ctrl+Enter",
    section: "Forms",
  },
];
