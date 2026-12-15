import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineCommand, noPositionals } from "~/cli/command";
import { inspectProviderSetup } from "~/setup/providers";
import { realPathOf, workspaceAt } from "~/state/workspace";
import { DEFAULT_SOURCE } from "~/workspace/source";

export const startCommand = defineCommand({
  group: "system",
  name: "start",
  needs: "daemon",
  parse: noPositionals("start"),
  async run(ctx) {
    if (ctx.hosted.kind !== "remote") {
      return;
    }
    const result = {
      id: ctx.hosted.id,
      pid: ctx.hosted.client.hello.pid,
      root: ctx.hosted.workspace.root,
      source: ctx.hosted.workspace.config,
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

      try {
        const providers = await inspectProviderSetup({
          state: ctx.flags.state,
          workspace: workspaceAt(ctx.flags.state, result.id, result.root),
        });
        if (!providers.hasActiveProvider) {
          const detected = providers.detected
            .filter((entry) => entry.taken === undefined)
            .map((entry) => entry.id);
          const detectedHint =
            detected.length > 0 ? ` (detected: ${detected.join(", ")})` : "";
          hints.push(
            `No model providers configured${detectedHint}. Run 'marbles setup' to configure providers.`
          );
        }
      } catch {
        // Non-fatal: do not fail `marbles start` if provider inspection cannot read state.
      }
    }

    ctx.output(result, ({ id, pid, root }) =>
      [`[process] pid ${String(pid)} hosts ${root} (${id})`, ...hints].join(
        "\n"
      )
    );
  },
  summary:
    "start the Marbles process if needed, host this workspace in it, and exit",
  usage: "start",
});
