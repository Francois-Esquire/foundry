import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineCommand } from "~/cli/command";
import { UsageError } from "~/cli/errors";
import { defaultWorkspacesDir } from "~/paths";
import { inspectProviderSetup } from "~/setup/providers";
import { realPathOf, workspaceAt } from "~/storage/workspace";
import { DEFAULT_SOURCE } from "~/workspace/source";

async function providerSetupHint(
  flags: {
    readonly marblesDir: string;
    readonly workspacesDir?: string;
  },
  id: string,
  root: string
): Promise<string | undefined> {
  try {
    const workspacesDir =
      flags.workspacesDir ?? defaultWorkspacesDir(flags.marblesDir);
    const providers = await inspectProviderSetup({
      marblesDir: flags.marblesDir,
      workspace: workspaceAt(workspacesDir, id, root),
    });
    if (providers.hasActiveProvider) {
      return undefined;
    }
    const detected = providers.detected
      .filter((entry) => entry.taken === undefined)
      .map((entry) => entry.id);
    const detectedHint =
      detected.length > 0 ? ` (detected: ${detected.join(", ")})` : "";
    return `No model providers configured${detectedHint}. Run 'marbles setup' to configure providers.`;
  } catch {
    // Non-fatal: do not fail `marbles start` if provider inspection cannot read state.
    return undefined;
  }
}

export const startCommand = defineCommand({
  flags: {
    switches: new Set(["--no-triggers"]),
  },
  group: "system",
  name: "start",
  needs: "none",
  parse(positionals: readonly string[]): { readonly noTriggers: boolean } {
    let noTriggers = false;
    for (const word of positionals) {
      if (word === "--no-triggers") {
        noTriggers = true;
      } else {
        throw new UsageError(`start takes no arguments (got "${word}")`);
      }
    }
    return { noTriggers };
  },
  async run(ctx, args) {
    await ctx.attachWorkspace(
      async (hosted) => {
        if (hosted.kind !== "remote") {
          return;
        }
        const result = {
          id: hosted.id,
          pid: hosted.client.hello.pid,
          root: hosted.workspace.root,
          source: hosted.workspace.config,
          ...(args.noTriggers ? { triggers: false } : {}),
        };

        const hints: string[] = [];
        if (!ctx.flags.json) {
          const localRoot = realPathOf(ctx.flags.directory);
          const hostedRoot = realPathOf(result.root);
          if (
            !ctx.flags.sourceExplicit &&
            hostedRoot !== localRoot &&
            existsSync(resolve(ctx.flags.directory, DEFAULT_SOURCE))
          ) {
            hints.push(
              `Hosting main checkout (${result.root}); pass --source ./.foundry/marbles to host this worktree.`
            );
          }

          const providerHint = await providerSetupHint(
            ctx.flags,
            result.id,
            result.root
          );
          if (providerHint !== undefined) {
            hints.push(providerHint);
          }
        }

        ctx.output(result, ({ id, pid, root }) =>
          [
            `[process] pid ${String(pid)} hosts ${root} (${id})${args.noTriggers ? " · triggers disabled" : ""}`,
            ...hints,
          ].join("\n")
        );
      },
      { triggers: !args.noTriggers }
    );
  },
  summary:
    "start the Marbles process if needed, host this workspace in it, and exit",
  usage: [
    {
      command: "start",
      summary:
        "start the Marbles process if needed, host this workspace in it, and exit",
    },
    {
      command: "start --no-triggers",
      summary:
        "host this workspace without activating background schedule() and monitor() triggers",
    },
  ],
});
