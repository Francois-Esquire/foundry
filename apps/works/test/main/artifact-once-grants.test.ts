import {
  MODULE_HOST_PRINCIPAL,
  moduleCapabilityScope,
  moduleIdSchema,
  moduleInstallationPrincipal,
} from "@foundry/modules";
import { describe, expect, it } from "vitest";
import {
  ARTIFACT_CAPABILITIES,
  bindingOnly,
  createPolicy,
} from "~/main/artifacts/gateway/contract";
import {
  type CreatedArtifactResponse,
  createBoundArtifactHarness,
  tempDir,
} from "../helpers/artifact-capabilities";

describe("Gateway works.artifacts.* Allow-once grants", () => {
  it("admits works.artifacts.create, works.artifacts.save, and works.editors.binding with single Allow-once grants and denies second invocations", async () => {
    const dir = await tempDir("works-artifact-once-");
    const { bindings, env, startApp, userArtifacts } =
      await createBoundArtifactHarness(dir);

    try {
      const { client, installationId, session } = await startApp(
        "One-Use Artifact App",
        ["works.editors.binding", "works.artifacts.read"]
      );
      const principal = moduleInstallationPrincipal(installationId);

      // Issue a one-use grant for works.artifacts.create
      const createPending = await env.modules.authorization.request({
        holder: { kind: "exact", principal },
        reason: "Create one companion document",
        requestedBy: principal,
        scope: moduleCapabilityScope({
          capability: ARTIFACT_CAPABILITIES.create,
          constraintsDigest: createPolicy.resolve({
            maxBytes: 1024,
            mimeTypes: [
              "text/markdown",
              "application/vnd.foundry.workbook+json",
            ],
          }).digest,
          version: 1,
        }),
      });
      await env.modules.authorization.approve(createPending.id, {
        approver: MODULE_HOST_PRINCIPAL,
        rootAuthority: true,
        usesRemaining: 1,
      });

      const created = await client.call<CreatedArtifactResponse>("create", {
        content: "# Created once",
        mime: "text/markdown",
        name: "Once Note",
        path: "once.md",
        request: "once-create-1",
      });
      expect(created.retried, "first once-approved create succeeds").toBe(
        false
      );
      expect(created.binding, "write binding opened on create").toBeTruthy();

      await expect(
        client.call("create", {
          content: "# Second create",
          mime: "text/markdown",
          name: "Twice Note",
          path: "twice.md",
          request: "once-create-2",
        }),
        "second independent create is denied after Allow-once grant is exhausted"
      ).rejects.toMatchObject({ code: "unauthorized" });

      // Issue a one-use grant for works.artifacts.save
      const savePending = await env.modules.authorization.request({
        holder: { kind: "exact", principal },
        reason: "Save one edit",
        requestedBy: principal,
        scope: moduleCapabilityScope({
          capability: ARTIFACT_CAPABILITIES.save,
          constraintsDigest: bindingOnly(ARTIFACT_CAPABILITIES.save).resolve(
            null
          ).digest,
          version: 1,
        }),
      });
      await env.modules.authorization.approve(savePending.id, {
        approver: MODULE_HOST_PRINCIPAL,
        rootAuthority: true,
        usesRemaining: 1,
      });

      const saved = await client.call<{
        readonly digest: string;
        readonly kind: string;
      }>("save", {
        binding: created.binding,
        expectedDigest: created.digest,
        request: "once-save-1",
        text: "# Updated once",
      });
      expect(saved.kind, "first once-approved save succeeds").toBe("saved");

      const persisted = await userArtifacts.readFile(
        created.contentId,
        "once.md"
      );
      expect(
        new TextDecoder().decode(persisted?.blob),
        "saved text written to artifact"
      ).toBe("# Updated once");

      await expect(
        client.call("save", {
          binding: created.binding,
          expectedDigest: saved.digest,
          request: "once-save-2",
          text: "# Updated twice",
        }),
        "second independent save is denied after Allow-once grant is exhausted"
      ).rejects.toMatchObject({ code: "unauthorized" });

      // Verify explicit claimId replay on works.editors.binding Allow-once grant
      const bindingApp = await startApp("One-Use Binding App", []);
      const bindingPrincipal = moduleInstallationPrincipal(
        bindingApp.installationId
      );
      const opened = bindings.open(
        {
          artifactId: created.artifactId,
          contentId: created.contentId,
          entry: "once.md",
          mode: "write",
        },
        {
          contentId: bindingApp.runtime.contentId,
          generation: bindingApp.runtime.generation,
          installationId: bindingApp.installationId,
          moduleId: moduleIdSchema.parse(bindingApp.mod.id),
          runtimeInstanceId: bindingApp.runtime.runtimeInstanceId,
        }
      );
      const bindingPending = await env.modules.authorization.request({
        holder: { kind: "exact", principal: bindingPrincipal },
        reason: "Inspect bound document once",
        requestedBy: bindingPrincipal,
        scope: moduleCapabilityScope({
          capability: ARTIFACT_CAPABILITIES.binding,
          constraintsDigest: bindingOnly(ARTIFACT_CAPABILITIES.binding).resolve(
            null
          ).digest,
          version: 1,
        }),
      });
      await env.modules.authorization.approve(bindingPending.id, {
        approver: MODULE_HOST_PRINCIPAL,
        rootAuthority: true,
        usesRemaining: 1,
      });

      const inspected = await bindingApp.client.call<{
        readonly artifactId: string;
      }>("binding", { binding: opened.id });
      expect(
        inspected.artifactId,
        "first once-approved binding inspect succeeds via shared invocation claimId"
      ).toBe(created.artifactId);

      await expect(
        bindingApp.client.call("binding", { binding: opened.id }),
        "second binding inspect is denied after Allow-once grant is spent"
      ).rejects.toMatchObject({ code: "unauthorized" });

      await bindingApp.session.return();
      await session.return();
    } finally {
      await env.sessions.shutdown();
    }
  });
});
