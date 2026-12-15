import { defineCommand } from "~/cli/command";
import { UsageError } from "~/cli/errors";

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
        ctx.output(
          result,
          ({ id, pid, root }) =>
            `[process] pid ${String(pid)} hosts ${root} (${id})${args.noTriggers ? " · triggers disabled" : ""}`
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
