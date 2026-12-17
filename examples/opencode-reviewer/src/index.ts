import { agent } from "@foundry.sh/marbles";
import {
  Artifacts,
  Engine,
  MemoryArtifactStore,
  MemorySessionStore,
  Models,
  ProviderConfiguration,
} from "@foundry.sh/marbles/lib";
import { opencode } from "@foundry.sh/marbles/providers/opencode";

export const reviewer = agent({
  name: "reviewer",
  prompt: "Review the changes and report any issues.",
  provider: "opencode",
});

export async function runReviewer(promptText?: string): Promise<string> {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined
    )
  );
  const models = new Models();
  const providers = new ProviderConfiguration({
    declared: [opencode.configure({ id: "opencode" }).entry],
    environment,
    models,
    plugins: [opencode],
  });
  await providers.refresh();

  const engine = new Engine({
    artifacts: new Artifacts({ store: new MemoryArtifactStore() }),
    containers: () =>
      Promise.reject(new Error("no sandbox runtime configured")),
    models,
    providers,
    root: process.cwd(),
    sessions: new MemorySessionStore(),
    workspaceId: "opencode-reviewer",
  });

  try {
    const session = await engine.agents.session(reviewer);
    const reply = await session.generate(
      promptText ?? "Review the changes and report any issues."
    );
    return reply.text;
  } finally {
    await engine.dispose();
  }
}

if (import.meta.main) {
  const promptArg = process.argv.slice(2).join(" ").trim();
  const output = await runReviewer(promptArg || undefined);
  console.log(output);
}
