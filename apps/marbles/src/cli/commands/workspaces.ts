import { resolve } from "node:path";
import { defineCommand } from "~/cli/command";
import { UsageError } from "~/cli/errors";
import { statusText, workspaceLines } from "~/cli/format/status";
import { loadSettings } from "~/cli/settings";
import { ResourceNotFoundError } from "~/lib/definitions/resources";
import { defaultWorkspacesDir, settingsPath } from "~/paths";
import { DaemonCommandError } from "~/process/contract";
import {
  canonicalWorkspacePlacement,
  resolveWorkspace,
  type WorkspaceInventoryEntry,
} from "~/process/resolve";
import { readStatus, type WorkspaceStatus } from "~/process/status";
import { workspaceStorage } from "~/storage/workspace";

type WorkspacesArgs =
  | { readonly action: "list" }
  | { readonly action: "get"; readonly id: string };

function findWorkspaceInReport(
  workspaces: readonly WorkspaceStatus[],
  selector: string,
  cwd: string,
  marblesDir: string,
  workspacesDir: string
): WorkspaceStatus {
  const inventory: WorkspaceInventoryEntry[] = workspaces.map((workspace) => ({
    config: workspace.config,
    hosted: workspace.hosted,
    id: workspace.id,
    root: workspace.root,
    state: workspace.alive ? "ready" : "stopped",
  }));
  const resolved = resolveWorkspace(inventory, {
    cwd,
    marblesDir,
    selector,
    workspacesDir,
  });
  if (!resolved.ok) {
    if (resolved.error.code === "ambiguous_workspace") {
      throw new DaemonCommandError(
        resolved.error.code,
        resolved.error.message,
        {
          ...(resolved.error.candidates === undefined
            ? {}
            : { candidates: resolved.error.candidates }),
          ...(resolved.error.hint === undefined
            ? {}
            : { hint: resolved.error.hint }),
        }
      );
    }
    throw new ResourceNotFoundError(`no workspace "${selector}"`);
  }
  const resolvedId =
    resolved.workspace.kind === "recorded"
      ? resolved.workspace.entry.id
      : undefined;
  const found =
    resolvedId === undefined
      ? undefined
      : workspaces.find((workspace) => workspace.id === resolvedId);
  if (found === undefined) {
    throw new ResourceNotFoundError(`no workspace "${selector}"`);
  }
  return found;
}

export const workspacesCommand = defineCommand({
  group: "resources",
  name: "workspaces",
  needs: "none",
  parse(positionals: readonly string[]): WorkspacesArgs {
    const [first, ...rest] = positionals;
    if (first === undefined || first === "list") {
      if (rest.length > 0) {
        throw new UsageError("workspaces list takes no arguments");
      }
      return { action: "list" };
    }
    if (first === "get") {
      const [id, ...extra] = rest;
      if (id === undefined || extra.length > 0) {
        throw new UsageError(
          "workspaces get takes one workspace id or directory"
        );
      }
      return { action: "get", id };
    }
    throw new UsageError("workspaces takes list or get <id|dir>");
  },
  async run(ctx, args) {
    const marblesDir = resolve(ctx.flags.marblesDir);
    const workspacesDir = resolve(
      ctx.flags.workspacesDir ?? defaultWorkspacesDir(marblesDir)
    );
    const report = await readStatus(marblesDir, workspacesDir);
    if (args.action === "get") {
      const found = findWorkspaceInReport(
        report.workspaces,
        args.id,
        ctx.flags.directory,
        marblesDir,
        workspacesDir
      );
      ctx.output(found, (value) => workspaceLines(value).join("\n"));
      return;
    }
    const placed = canonicalWorkspacePlacement(
      ctx.flags.config,
      ctx.flags.directory,
      {
        ...(ctx.flags.sourceExplicit ? { exactSource: true } : {}),
        marblesDir,
        workspacesDir,
      }
    );
    const here = workspaceStorage(workspacesDir, placed.root).id;
    if (ctx.interactive && !ctx.flags.json) {
      const [{ showStatus }, { applyTheme }] = await Promise.all([
        import("~/tui/views/status"),
        import("~/tui/theme"),
      ]);
      applyTheme(
        loadSettings(settingsPath(ctx.flags.marblesDir)).settings.theme
      );
      await showStatus({ here, report });
      return;
    }
    ctx.output(report, (value) => statusText(value, here));
  },
  summary: "the Marbles process and every workspace it has run",
  usage: [
    {
      command: "workspaces [list]",
      summary: "the Marbles process and every workspace it has run",
    },
    {
      command: "workspaces get <id|dir>",
      summary: "show one workspace's status, schedules, runs and observers",
    },
  ],
});
