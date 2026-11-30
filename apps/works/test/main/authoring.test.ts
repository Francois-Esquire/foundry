import { describe, expect, it } from "vitest";
import { vaultAuthoringModels } from "~/main/modules/authoring/models";
import {
  type AuthoringConversationView,
  applyAuthoringEvent,
} from "~/shared/authoring";
import { authoringFixture } from "../helpers/authoring";
import {
  credentialedScriptedModels,
  scriptedModels,
} from "../helpers/authoring-model";
import { startTestExecution } from "../helpers/execution";
import { openFakeVault } from "../helpers/fake-api";

describe("Sandboxed module authoring chat", () => {
  it("runs a scripted authoring turn in a sandboxed copy, streams events, and supports review/accept/settle", async () => {
    const { models } = scriptedModels([
      {
        tools: [
          {
            input: {
              content: "export const greeting = 'Hello from agent';\n",
              file_path: "/workspace/packages/app/src/greeting.ts",
            },
            name: "write",
          },
        ],
      },
      { text: "Added greeting.ts to the app." },
    ]);

    const execution = await startTestExecution({ models });
    const fixture = await authoringFixture({ execution });

    const abort = new AbortController();
    const stream = fixture.service.watch(fixture.module.id, abort.signal);
    const snapshot = await stream.next();
    expect(snapshot.done).toBe(false);
    let conversation: AuthoringConversationView | null =
      !snapshot.done && snapshot.value
        ? applyAuthoringEvent(null, snapshot.value)
        : null;

    const sent = await fixture.service.send(fixture.module.id, {
      binding: fixture.binding,
      prompt: "Add a greeting module",
      source: fixture.details.source,
    });

    // Drain stream until the turn settles.
    for (;;) {
      const next = await stream.next();
      if (next.done) {
        break;
      }
      conversation = applyAuthoringEvent(conversation, next.value);
      const turn = conversation?.turns.find(
        (candidate) => candidate.id === sent.id
      );
      if (turn && turn.status !== "queued" && turn.status !== "running") {
        break;
      }
    }

    const finished = conversation?.turns.find(
      (candidate) => candidate.id === sent.id
    );
    expect(finished?.status).toBe("complete");
    expect(finished?.proposal?.paths).toContain("packages/app/src/greeting.ts");
    expect(finished?.proposal?.status).toBe("pending");

    // Inspect proposal files & accept against matching binding.
    const files = await fixture.service.proposal(fixture.module.id, sent.id);
    expect(files.proposal["packages/app/src/greeting.ts"]).toContain(
      "Hello from agent"
    );

    const accepted = await fixture.service.accept(fixture.module.id, sent.id);
    expect(accepted.status).toBe("ready");

    // Save newer source directly and verify a still-pending proposal reports "stale".
    const updatedBinding = await fixture.library.saveSource(
      fixture.module.id,
      { ...fixture.details.source, "README.md": "changed externally" },
      fixture.binding
    );
    expect(updatedBinding.revision).toBeGreaterThan(fixture.binding.revision);
    const stale = await fixture.service.accept(fixture.module.id, sent.id);
    expect(stale.status).toBe("stale");

    // Settle as applied -> subsequent accept rejects because it is no longer pending.
    await fixture.service.settleProposal(fixture.module.id, sent.id, "applied");
    await expect(
      fixture.service.accept(fixture.module.id, sent.id)
    ).rejects.toThrow("no longer waiting for review");

    abort.abort();
    await stream.return();
    await fixture.service.shutdown();
    await fixture.sandboxes.shutdown();
  });

  it("routes authoring models from Vault credentials and throws when none are configured", async () => {
    const vault = await openFakeVault({ env: {} });
    const { factories, keys, models } = credentialedScriptedModels([]);
    const router = vaultAuthoringModels(models, vault, {
      gateway: factories.gateway as never,
    });

    // Without any API key configured, routing explains how to configure a provider.
    expect(() => router.route()).toThrow();

    // Once a Gateway key is saved in Vault, routing selects it cleanly.
    await vault.set("gateway", "apiKey", "test-secret-key");
    const selected = router.route();
    expect(selected.model).toBe("scripted/coder");
    expect(keys).toEqual(["test-secret-key"]);
  });
});
