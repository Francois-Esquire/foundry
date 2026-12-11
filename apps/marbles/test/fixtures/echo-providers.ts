import type { ProviderPlugin } from "~/lib/providers/plugins";
import { claudeCode } from "~/providers/claude-code";
import { codex } from "~/providers/codex";
import { echoInstance } from "../helpers/echo";

function echo<S>(plugin: ProviderPlugin<S>) {
  const { create } = plugin;
  plugin.create = (setup) => {
    const created = create(setup);
    return {
      ...created,
      ...(created.execution
        ? {
            execution: {
              ...created.execution,
              localDriver: undefined,
            },
          }
        : {}),
      provider: echoInstance(created.provider, () => undefined),
    };
  };
}

echo(claudeCode);
echo(codex);
