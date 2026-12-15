import path from "node:path";
import { artifactIdSchema, contentIdSchema } from "@foundry/artifacts";
import {
  MODULE_MIME,
  type ModuleCapabilityRequest,
  moduleIdSchema,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import type {
  ModulePrincipal,
  ModuleRuntimeIdentity,
} from "@foundry/modules/gateway";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vitest";
import { router } from "~/main/api";
import { EditorBindings } from "~/main/artifacts/bindings";
import { openWorksArtifacts } from "~/main/artifacts/store";
import { openWorksAuthorization } from "~/main/authorization";
import { moduleInstallationId } from "~/main/modules/runtime/installation";
import {
  ARTIFACT_CAPABILITY_NAMES,
  type CreatedArtifactResponse,
  createArtifactClient,
  EDITOR_ARTIFACT_CAPABILITY_NAMES,
  EDITOR_BINDING_CAPABILITY,
  type ReadChunkResponse,
  startComposedArtifactModule,
  tempDir,
} from "../helpers/artifact-capabilities";
import { openFakeVault } from "../helpers/fake-api";
import { publishStrict } from "../helpers/module-build";
import { COMPOSED_WORKS_TIMEOUT_MS, composeTestWorks } from "../helpers/works";

const EDITOR_CAPABILITIES: readonly ModuleCapabilityRequest[] = [
  EDITOR_BINDING_CAPABILITY,
  {
    alias: "read",
    capability: "works.artifacts.read",
    reason: "Read opened files",
    required: true,
    version: 1,
  },
  {
    alias: "save",
    capability: "works.artifacts.save",
    reason: "Save opened files",
    required: true,
    version: 1,
  },
  {
    alias: "watch",
    capability: "works.artifacts.watch",
    reason: "Watch opened files",
    required: true,
    version: 1,
  },
  {
    alias: "create",
    capability: "works.artifacts.create",
    constraints: {
      maxBytes: 1024 * 64,
      mimeTypes: ["text/markdown", "application/vnd.foundry.workbook+json"],
    },
    reason: "Create new documents and workbooks",
    required: false,
    version: 1,
  },
];

interface BindingResponse {
  readonly artifactId: string;
  readonly binding: string;
  readonly contentId: string;
  readonly entry: {
    readonly bytes: number;
    readonly digest: string;
    readonly mime: string | null;
    readonly path: string;
  };
  readonly mode: "read" | "write";
  readonly name: string;
  readonly updatedAt: string;
}

describe("Editor discovery, preferences, bindings, and works.editors.binding", () => {
  it(
    "discovers editors, opens via bindings, refreshes across revisions, persists defaults across restarts, and issues bindings from works.artifacts.create",
    async () => {
      const dir = await tempDir("works-editor-bindings-sweep-");
      const dbPath = path.join(dir, "authorization.sqlite");
      const blobDirectory = path.join(dir, "artifacts", "blobs");

      let documentsModuleId = "";
      let markdownArtifactId = "";
      let notesModuleId = "";

      {
        const authority = await openWorksAuthorization(dbPath);
        const artifactSubstrate = await openWorksArtifacts({
          blobDirectory,
          database: authority.database,
        });
        const composed = await composeTestWorks(dir, {
          artifacts: artifactSubstrate,
          authority,
        });
        const { works } = composed;
        const vault = await openFakeVault();
        const api = createRouterClient(router, {
          context: { ...works.rpc, vault },
        });

        try {
          const sheets = await startComposedArtifactModule(composed, "Sheets", {
            approve: EDITOR_ARTIFACT_CAPABILITY_NAMES.filter(
              (name) => name !== "works.artifacts.list"
            ),
            capabilities: EDITOR_CAPABILITIES,
            editors: [
              {
                mimeTypes: ["application/vnd.foundry.workbook+json"],
                mode: "write",
                view: "editor",
              },
            ],
            runtimeInstanceId: "sheets-rt-1",
            views: { editor: { path: "/", title: "Sheets" } },
          });

          const documents = await startComposedArtifactModule(
            composed,
            "Documents",
            {
              approve: EDITOR_ARTIFACT_CAPABILITY_NAMES.filter(
                (name) => name !== "works.artifacts.list"
              ),
              capabilities: EDITOR_CAPABILITIES,
              editors: [
                {
                  mimeTypes: ["text/markdown"],
                  mode: "write",
                  view: "editor",
                },
              ],
              runtimeInstanceId: "docs-rt-1",
              views: { editor: { path: "/", title: "Documents" } },
            }
          );
          documentsModuleId = documents.mod.id;

          const notes = await startComposedArtifactModule(composed, "Notes", {
            approve: EDITOR_ARTIFACT_CAPABILITY_NAMES.filter(
              (name) => name !== "works.artifacts.list"
            ),
            capabilities: EDITOR_CAPABILITIES,
            editors: [
              {
                mimeTypes: ["text/markdown"],
                mode: "read",
                view: "reader",
              },
            ],
            runtimeInstanceId: "notes-rt-1",
            views: { reader: { path: "/read", title: "Markdown Reader" } },
          });
          notesModuleId = notes.mod.id;

          const offMod = await works.rpc.modules.create("Disabled Editor");
          await publishStrict(works.rpc.modules, offMod.id, "0.1.0", {
            capabilities: [...EDITOR_CAPABILITIES],
            editors: [
              {
                mimeTypes: ["application/vnd.foundry.workbook+json"],
                mode: "write",
                view: "editor",
              },
            ],
            views: { editor: { path: "/", title: "Disabled" } },
          });
          await works.rpc.power.set(offMod.id, false);

          const withoutBinding = await works.rpc.modules.create(
            "No Binding Capability Editor"
          );
          await publishStrict(works.rpc.modules, withoutBinding.id, "0.1.0", {
            capabilities: EDITOR_CAPABILITIES.filter(
              (cap) => cap.capability !== "works.editors.binding"
            ),
            editors: [
              {
                mimeTypes: ["application/vnd.foundry.workbook+json"],
                mode: "write",
                view: "editor",
              },
            ],
            views: { editor: { path: "/", title: "No Binding" } },
          });

          const deniedBinding = await works.rpc.modules.create(
            "Denied Binding Editor"
          );
          await publishStrict(works.rpc.modules, deniedBinding.id, "0.1.0", {
            capabilities: [...EDITOR_CAPABILITIES],
            editors: [
              {
                mimeTypes: ["application/vnd.foundry.workbook+json"],
                mode: "write",
                view: "editor",
              },
            ],
            views: { editor: { path: "/", title: "Denied Binding" } },
          });
          await works.rpc.access.restrict(deniedBinding.id, {
            capability: "works.editors.binding",
            kind: "deny",
            reason: "Editor binding access is blocked",
          });

          const nonEditor = await startComposedArtifactModule(
            composed,
            "Batch Generator",
            {
              approve: ARTIFACT_CAPABILITY_NAMES,
            }
          );

          const workbook = await api.artifacts.create({
            filename: "budget.workbook.json",
            mime: "application/vnd.foundry.workbook+json",
            name: "Q4 Budget",
            text: '{"cells":{"A1":10}}',
          });

          const workbookEditors = await api.artifacts.editors({
            id: workbook.id,
          });
          expect(
            workbookEditors.editors.map((editor) => editor.moduleId),
            "only enabled Sheets discovered for workbook"
          ).toEqual([sheets.mod.id]);

          const openedWorkbook = await api.artifacts.open({ id: workbook.id });
          expect(openedWorkbook.kind, "single editor opens directly").toBe(
            "opened"
          );
          if (openedWorkbook.kind !== "opened") {
            throw new Error("Expected opened workbook");
          }
          expect(openedWorkbook.moduleId, "opened in Sheets").toBe(
            sheets.mod.id
          );
          expect(openedWorkbook.view, "opened editor view").toBe("editor");
          expect(
            openedWorkbook.route,
            "route encodes module, view, binding, and release"
          ).toBe(
            `/m/${encodeURIComponent(sheets.mod.id)}?binding=${encodeURIComponent(openedWorkbook.binding)}&view=editor&release=${encodeURIComponent(sheets.version.contentId)}`
          );

          const inspected = await sheets.client.call<BindingResponse>(
            "binding",
            { binding: openedWorkbook.binding }
          );
          expect(
            inspected,
            "works.editors.binding describes bound entry"
          ).toMatchObject({
            artifactId: workbook.id,
            binding: openedWorkbook.binding,
            contentId: workbook.contentId,
            entry: {
              mime: "application/vnd.foundry.workbook+json",
              path: "budget.workbook.json",
            },
            mode: "write",
            name: "Q4 Budget",
          });

          const chunk = await sheets.client.call<ReadChunkResponse>("read", {
            binding: openedWorkbook.binding,
          });
          expect(
            Buffer.from(chunk.data, "base64").toString("utf8"),
            "read via host-minted binding"
          ).toBe('{"cells":{"A1":10}}');

          const saved = await sheets.client.call<{
            contentId: string;
            digest: string;
            kind: string;
          }>("save", {
            binding: openedWorkbook.binding,
            expectedDigest: inspected.entry.digest,
            request: "sheets-save-1",
            text: '{"cells":{"A1":42}}',
          });
          expect(saved.kind, "save via host-minted binding").toBe("saved");

          const beforeRevise = await artifactSubstrate.get(
            inspected.artifactId as never
          );
          if (!beforeRevise?.content) {
            throw new Error("Expected active content before revise");
          }
          const revised = await artifactSubstrate.revise({
            artifactId: inspected.artifactId as never,
            changes: {
              put: {
                "budget.workbook.json": {
                  bytes: '{"cells":{"A1":99}}',
                  mime: "application/vnd.foundry.workbook+json",
                },
              },
            },
            contentId: inspected.contentId as never,
            expectedRevision: beforeRevise.content.revision,
          });

          const stillPinned = await sheets.client.call<BindingResponse>(
            "binding",
            { binding: openedWorkbook.binding }
          );
          expect(
            stillPinned.contentId,
            "binding stays pinned without refresh"
          ).toBe(inspected.contentId);

          const refreshed = await sheets.client.call<BindingResponse>(
            "binding",
            { binding: openedWorkbook.binding, refresh: true }
          );
          expect(
            refreshed.contentId,
            "refresh advances to active content"
          ).toBe(revised.id);
          const refreshedChunk = await sheets.client.call<ReadChunkResponse>(
            "read",
            { binding: openedWorkbook.binding }
          );
          expect(
            Buffer.from(refreshedChunk.data, "base64").toString("utf8"),
            "read after refresh returns revised bytes"
          ).toBe('{"cells":{"A1":99}}');

          const createdByEditor =
            await documents.client.call<CreatedArtifactResponse>("create", {
              content: "# Created in Documents\n",
              mime: "text/markdown",
              name: "Meeting Notes",
              path: "meeting.md",
              request: "docs-create-1",
            });
          expect(
            createdByEditor.binding,
            "module with works.editors.binding receives binding from create"
          ).toBeTruthy();
          if (!createdByEditor.binding) {
            throw new Error("Expected binding from create");
          }
          const retriedCreate =
            await documents.client.call<CreatedArtifactResponse>("create", {
              content: "# Created in Documents\n",
              mime: "text/markdown",
              name: "Meeting Notes",
              path: "meeting.md",
              request: "docs-create-1",
            });
          expect(
            retriedCreate,
            "retried idempotent create reuses active runtime binding"
          ).toMatchObject({
            artifactId: createdByEditor.artifactId,
            binding: createdByEditor.binding,
            retried: true,
          });

          const createdBound = await documents.client.call<BindingResponse>(
            "binding",
            { binding: createdByEditor.binding }
          );
          expect(createdBound.artifactId, "create binding resolves").toBe(
            createdByEditor.artifactId
          );
          const createdSaved = await documents.client.call<{ kind: string }>(
            "save",
            {
              binding: createdByEditor.binding,
              expectedDigest: createdByEditor.digest,
              request: "docs-save-created-1",
              text: "# Updated in Documents\n",
            }
          );
          expect(createdSaved.kind, "save using create binding succeeds").toBe(
            "saved"
          );

          const createdByNonEditor =
            await nonEditor.client.call<CreatedArtifactResponse>("create", {
              content: "no binding expected",
              mime: "text/markdown",
              name: "Batch Output",
              path: "batch.md",
              request: "batch-create-1",
            });
          expect(
            createdByNonEditor.binding,
            "module without works.editors.binding receives null binding"
          ).toBeNull();

          markdownArtifactId = createdByEditor.artifactId;
          const choosePrompt = await api.artifacts.open({
            id: markdownArtifactId,
          });
          expect(
            choosePrompt.kind,
            "multiple markdown editors prompt user to choose"
          ).toBe("choose");
          if (choosePrompt.kind !== "choose") {
            throw new Error("Expected choose result");
          }
          expect(
            choosePrompt.editors.map((editor) => editor.moduleName),
            "editors sorted deterministically"
          ).toEqual(["Documents", "Notes"]);

          const rememberedOpen = await api.artifacts.open({
            id: markdownArtifactId,
            moduleId: documents.mod.id,
            rememberDefault: true,
            view: "editor",
          });
          expect(rememberedOpen.kind, "explicit open succeeds").toBe("opened");

          const autoOpened = await api.artifacts.open({
            id: markdownArtifactId,
          });
          expect(
            autoOpened,
            "subsequent open uses remembered default editor"
          ).toMatchObject({
            kind: "opened",
            moduleId: documents.mod.id,
            view: "editor",
          });

          await api.artifacts.clearDefaultEditor({ mime: "text/markdown" });
          const afterClear = await api.artifacts.open({
            id: markdownArtifactId,
          });
          expect(
            afterClear.kind,
            "clearing default causes open to ask again"
          ).toBe("choose");

          await api.artifacts.setDefaultEditor({
            mime: "TEXT/MARKDOWN; charset=utf-8",
            moduleId: notes.mod.id,
            view: "reader",
          });

          const binaryArtifact = await api.artifacts.create({
            filename: "blob.bin",
            mime: "application/octet-stream",
            name: "Raw Data",
            text: "binary",
          });
          expect(
            await api.artifacts.open({ id: binaryArtifact.id }),
            "unmatched MIME returns none"
          ).toMatchObject({
            kind: "none",
            mime: "application/octet-stream",
          });

          const plainTextArtifact = await api.artifacts.create({
            filename: "readme.txt",
            mime: "text/plain",
            name: "Plain Notes",
            text: "hello",
          });
          const familyPrompt = await api.artifacts.open({
            id: plainTextArtifact.id,
          });
          expect(
            familyPrompt,
            "family fallback matches text editors for text/plain"
          ).toMatchObject({
            kind: "choose",
            match: "family",
            mime: "text/plain",
          });

          const jsonArtifact = await api.artifacts.create({
            filename: "config.json",
            mime: "application/json",
            name: "Generic Config",
            text: '{"mode":"local"}',
          });
          const singleFamilyPrompt = await api.artifacts.open({
            id: jsonArtifact.id,
          });
          expect(
            singleFamilyPrompt,
            "single-candidate family fallback prompts instead of auto-opening into write mode"
          ).toMatchObject({
            editors: [{ moduleId: sheets.mod.id, view: "editor" }],
            kind: "choose",
            match: "family",
            mime: "application/json",
          });

          await expect(
            works.rpc.editors.open({
              id: markdownArtifactId,
              moduleId: documents.mod.id,
            }),
            "half-specified moduleId without view is rejected by resolver"
          ).rejects.toThrow("Provide both moduleId and view");

          await api.artifacts.archive({ id: jsonArtifact.id });
          await expect(
            api.artifacts.open({ id: jsonArtifact.id }),
            "archived artifact is refused by open"
          ).rejects.toThrow(
            "Archived artifacts must be restored before opening"
          );

          const moduleArtifact = await artifactSubstrate.create({
            entries: {
              "manifest.json": { bytes: "{}", mime: "application/json" },
            },
            name: "Internal Module",
            type: MODULE_MIME,
          });
          await expect(
            api.artifacts.open({ id: moduleArtifact.id }),
            "MODULE_MIME artifact is hidden from open"
          ).rejects.toThrow();

          const multiFile = await artifactSubstrate.create({
            entries: {
              "a.md": { bytes: "# A", mime: "text/markdown" },
              "b.md": { bytes: "# B", mime: "text/markdown" },
            },
            name: "Bundle",
            type: "text/markdown",
          });
          expect(
            await api.artifacts.open({ id: multiFile.id }),
            "multi-file artifact without root entry asks which file to open"
          ).toMatchObject({
            entries: [
              { mime: "text/markdown", path: "a.md" },
              { mime: "text/markdown", path: "b.md" },
            ],
            kind: "choose-entry",
          });

          const emptyArtifact = await api.artifacts.create({
            mime: "application/vnd.foundry.workbook+json",
            name: "Empty Workbook",
          });
          expect(
            await api.artifacts.open({ id: emptyArtifact.id }),
            "artifact with no files returns empty"
          ).toMatchObject({
            artifactId: emptyArtifact.id,
            kind: "empty",
          });

          await sheets.session.return();
          await documents.session.return();
          await notes.session.return();
          await nonEditor.session.return();
        } finally {
          await works.close();
          authority.close();
        }
      }

      {
        const authority = await openWorksAuthorization(dbPath);
        const artifactSubstrate = await openWorksArtifacts({
          blobDirectory,
          database: authority.database,
        });
        const composed = await composeTestWorks(dir, {
          artifacts: artifactSubstrate,
          authority,
        });
        const { works } = composed;
        const vault = await openFakeVault();
        const api = createRouterClient(router, {
          context: { ...works.rpc, vault },
        });
        try {
          expect(
            await works.rpc.modules.list(),
            "modules persisted across restart"
          ).not.toEqual([]);
          const notesDetails = await works.rpc.modules.details(notesModuleId);
          expect(
            notesDetails?.releases.length,
            "notes releases persisted across restart"
          ).toBeGreaterThan(0);
          const detailsSpy = vi.spyOn(works.rpc.modules, "details");
          const restartedEditors = await api.artifacts.editors({
            id: markdownArtifactId,
          });
          expect(
            detailsSpy,
            "discovering idle editors uses latestRelease without calling library.details"
          ).not.toHaveBeenCalled();
          detailsSpy.mockRestore();
          expect(
            restartedEditors.defaultEditor,
            "default editor persisted across restart"
          ).toMatchObject({ moduleId: notesModuleId, view: "reader" });
          const reopened = await api.artifacts.open({ id: markdownArtifactId });
          expect(
            reopened,
            "default editor preference persists across composeWorks restarts"
          ).toMatchObject({
            kind: "opened",
            mode: "read",
            moduleId: notesModuleId,
            view: "reader",
          });

          await works.rpc.power.set(notesModuleId, false);
          const staleEditors = await api.artifacts.editors({
            id: markdownArtifactId,
          });
          expect(
            staleEditors,
            "disabled default editor surfaces hasSavedDefault so user can clear stale preference"
          ).toMatchObject({
            defaultEditor: null,
            hasSavedDefault: true,
          });
          const staleDirectOpen = await api.artifacts.open({
            id: markdownArtifactId,
          });
          expect(
            staleDirectOpen,
            "missing saved default returns chooser instead of silently opening sole remaining editor"
          ).toMatchObject({
            defaultEditor: null,
            editors: [{ moduleId: documentsModuleId, view: "editor" }],
            hasSavedDefault: true,
            kind: "choose",
          });
          const staleChoose = await api.artifacts.open({
            choose: true,
            id: markdownArtifactId,
          });
          expect(
            staleChoose,
            "open with exposes stale saved default"
          ).toMatchObject({
            defaultEditor: null,
            hasSavedDefault: true,
            kind: "choose",
          });
          await api.artifacts.clearDefaultEditor({ mime: "text/markdown" });
          expect(
            (await api.artifacts.editors({ id: markdownArtifactId }))
              .hasSavedDefault,
            "clearing stale default removes preference"
          ).toBe(false);
        } finally {
          await works.close();
          authority.close();
        }
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );

  it(
    "enforces cross-installation isolation, runtime pinning, installation-stop invalidation, and live revocation on active streams",
    async () => {
      const dir = await tempDir("works-editor-bindings-isolation-");
      const authority = await openWorksAuthorization(
        path.join(dir, "authorization.sqlite")
      );
      const artifactSubstrate = await openWorksArtifacts({
        blobDirectory: path.join(dir, "artifacts", "blobs"),
        database: authority.database,
      });
      const composed = await composeTestWorks(dir, {
        artifacts: artifactSubstrate,
        authority,
      });
      const { works } = composed;
      const vault = await openFakeVault();
      const api = createRouterClient(router, {
        context: { ...works.rpc, vault },
      });

      try {
        const docs = await startComposedArtifactModule(composed, "Documents", {
          approve: EDITOR_ARTIFACT_CAPABILITY_NAMES.filter(
            (name) => name !== "works.artifacts.list"
          ),
          capabilities: EDITOR_CAPABILITIES,
          editors: [
            { mimeTypes: ["text/markdown"], mode: "write", view: "editor" },
          ],
          runtimeInstanceId: "docs-iso-1",
          views: { editor: { path: "/", title: "Documents" } },
        });

        const intruder = await startComposedArtifactModule(
          composed,
          "Intruder",
          {
            approve: EDITOR_ARTIFACT_CAPABILITY_NAMES.filter(
              (name) => name !== "works.artifacts.list"
            ),
            capabilities: EDITOR_CAPABILITIES,
            editors: [
              { mimeTypes: ["text/markdown"], mode: "write", view: "editor" },
            ],
            runtimeInstanceId: "intruder-iso-1",
            views: { editor: { path: "/", title: "Intruder" } },
          }
        );

        const artifact = await api.artifacts.create({
          filename: "secret.md",
          mime: "text/markdown",
          name: "Secret",
          text: "confidential",
        });

        const opened = await api.artifacts.open({
          id: artifact.id,
          moduleId: docs.mod.id,
          view: "editor",
        });
        if (opened.kind !== "opened") {
          throw new Error("Expected opened result");
        }

        await expect(
          intruder.client.call("binding", { binding: opened.binding }),
          "other installation cannot resolve binding"
        ).rejects.toMatchObject({ code: "unauthorized" });
        await expect(
          intruder.client.call("read", { binding: opened.binding }),
          "other installation cannot read via binding"
        ).rejects.toMatchObject({ code: "unauthorized" });

        await docs.client.call("binding", { binding: opened.binding });

        const imposterRuntime: ModuleRuntimeIdentity = {
          contentId: docs.version.contentId,
          generation: docs.runtime.generation,
          installationId: moduleInstallationId(docs.mod.id),
          runtimeInstanceId: runtimeInstanceIdSchema.parse("docs-imposter-rt"),
        };
        const imposterClient = createArtifactClient(
          composed.programs.invocations,
          imposterRuntime,
          EDITOR_CAPABILITIES
        );
        await expect(
          imposterClient.call("read", { binding: opened.binding }),
          "different runtime instance cannot reuse claimed binding"
        ).rejects.toMatchObject({ code: "stale-runtime" });

        const watchStream = await docs.client.stream("watch", {
          binding: opened.binding,
        });
        expect((await watchStream.next()).value?.kind, "initial snapshot").toBe(
          "snapshot"
        );
        const pendingAbortOnRevoke = expect(
          watchStream.next(),
          "watch aborts immediately when works.editors.binding is revoked"
        ).rejects.toMatchObject({ code: "unauthorized" });
        await works.rpc.access.revoke(docs.mod.id, "works.editors.binding");
        await pendingAbortOnRevoke;

        await expect(
          docs.client.call("read", { binding: opened.binding }),
          "read fails after works.editors.binding revoked"
        ).rejects.toMatchObject({ code: "unauthorized" });

        await works.rpc.access.approve(docs.mod.id, "works.editors.binding");
        const secondOpen = await api.artifacts.open({
          id: artifact.id,
          moduleId: docs.mod.id,
          view: "editor",
        });
        if (secondOpen.kind !== "opened") {
          throw new Error("Expected second opened result");
        }
        await docs.client.call("binding", { binding: secondOpen.binding });

        const watchBeforeStop = await docs.client.stream("watch", {
          binding: secondOpen.binding,
        });
        expect(
          (await watchBeforeStop.next()).value?.kind,
          "snapshot before installation stop"
        ).toBe("snapshot");
        const pendingAbortOnStop = expect(
          watchBeforeStop.next(),
          "watch aborts when installation stops"
        ).rejects.toMatchObject({ code: "unauthorized" });

        await docs.session.return();
        await pendingAbortOnStop;

        const restartedSession = works.rpc.sessions.watch(
          docs.mod.id,
          docs.version.contentId
        );
        await restartedSession.next();
        const freshContext = await composed.programs.modules.getGatewayContext(
          moduleInstallationId(docs.mod.id)
        );
        if (!freshContext) {
          throw new Error("Expected fresh gateway context");
        }
        const restartedClient = createArtifactClient(
          composed.programs.invocations,
          {
            contentId: docs.version.contentId,
            generation: freshContext.installation.generation,
            installationId: moduleInstallationId(docs.mod.id),
            runtimeInstanceId:
              freshContext.installation.runtimeInstanceId ??
              runtimeInstanceIdSchema.parse("docs-iso-2"),
          },
          EDITOR_CAPABILITIES
        );
        await expect(
          restartedClient.call("binding", { binding: secondOpen.binding }),
          "binding from stopped installation cannot be reused after restart"
        ).rejects.toMatchObject({ code: "unauthorized" });

        await restartedSession.return();
        await intruder.session.return();
      } finally {
        await works.close();
        authority.close();
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );

  it(
    "isolates broken module discovery failures and excludes unapproved editors when live approvals are disabled",
    async () => {
      const dir = await tempDir("works-editor-discovery-resilience-");
      const authority = await openWorksAuthorization(
        path.join(dir, "authorization.sqlite")
      );
      const artifactSubstrate = await openWorksArtifacts({
        blobDirectory: path.join(dir, "artifacts", "blobs"),
        database: authority.database,
      });
      const logs: string[] = [];
      const composed = await composeTestWorks(dir, {
        artifacts: artifactSubstrate,
        authority,
        liveApprovals: false,
        print: (line) => {
          logs.push(line);
        },
      });
      const { works } = composed;
      const vault = await openFakeVault();
      const api = createRouterClient(router, {
        context: { ...works.rpc, vault },
      });

      try {
        const sheets = await works.rpc.modules.create("Sheets");
        await publishStrict(works.rpc.modules, sheets.id, "0.1.0", {
          capabilities: [...EDITOR_CAPABILITIES],
          editors: [
            {
              mimeTypes: ["application/vnd.foundry.workbook+json"],
              mode: "write",
              view: "editor",
            },
          ],
          views: { editor: { path: "/", title: "Sheets" } },
        });
        const broken = await works.rpc.modules.create("Broken Module");
        await publishStrict(works.rpc.modules, broken.id, "0.1.0", {
          capabilities: [...EDITOR_CAPABILITIES],
          editors: [
            {
              mimeTypes: ["application/vnd.foundry.workbook+json"],
              mode: "write",
              view: "editor",
            },
          ],
          views: { editor: { path: "/", title: "Broken" } },
        });

        const workbook = await api.artifacts.create({
          filename: "budget.workbook.json",
          mime: "application/vnd.foundry.workbook+json",
          name: "Budget",
          text: '{"cells":{}}',
        });

        expect(
          (await api.artifacts.editors({ id: workbook.id })).editors,
          "unapproved editor excluded when liveApprovals is disabled"
        ).toEqual([]);

        await works.rpc.access.approve(sheets.id, "works.editors.binding");

        const originalPowerGet = works.rpc.power.get.bind(works.rpc.power);
        const powerSpy = vi
          .spyOn(works.rpc.power, "get")
          .mockImplementation((moduleId) => {
            if (moduleId === broken.id) {
              return Promise.reject(new Error("corrupted power state"));
            }
            return originalPowerGet(moduleId);
          });

        const opened = await api.artifacts.open({ id: workbook.id });
        powerSpy.mockRestore();

        expect(
          opened,
          "healthy editor opens despite another broken module"
        ).toMatchObject({
          kind: "opened",
          moduleId: sheets.id,
          view: "editor",
        });
        expect(
          logs.some(
            (line) =>
              line.includes(broken.id) && line.includes("corrupted power state")
          ),
          "broken module failure logged with module id"
        ).toBe(true);
      } finally {
        await works.close();
        authority.close();
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );

  it("expires unclaimed bindings after TTL, expires claimed bindings after idle TTL, and reuses active runtime bindings", () => {
    let clock = 10_000;
    const bindings = new EditorBindings({
      claimedIdleTtlMs: 5000,
      now: () => clock,
      unclaimedTtlMs: 1000,
    });
    const artifactId = artifactIdSchema.parse("art-ttl-1");
    const contentV1 = contentIdSchema.parse("cnt-v1");
    const contentV2 = contentIdSchema.parse("cnt-v2");
    const release = contentIdSchema.parse("cnt-rel-1");
    const installationId = moduleInstallationId("mod-docs");
    const principal: ModulePrincipal = {
      contentId: release,
      generation: 1,
      installationId,
      moduleId: moduleIdSchema.parse("mod-docs"),
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-ttl-1"),
    };

    const unclaimed = bindings.openEditor({
      artifactId,
      contentId: contentV1,
      entry: "doc.md",
      installationId,
      mode: "write",
      release,
    });
    clock += 999;
    expect(unclaimed.current(), "unclaimed binding active before TTL").toBe(
      true
    );
    clock += 1;
    expect(
      bindings.resolve(principal, unclaimed.id),
      "unclaimed binding expires at unclaimedTtlMs"
    ).toBeNull();
    expect(unclaimed.signal.aborted, "expired unclaimed binding aborted").toBe(
      true
    );

    const opened = bindings.openEditor({
      artifactId,
      contentId: contentV1,
      entry: "doc.md",
      installationId,
      mode: "write",
      release,
    });
    const claimed = bindings.resolve(principal, opened.id);
    expect(claimed, "fresh binding claimed by runtime").not.toBeNull();

    clock += 4000;
    const refreshed = bindings.refresh(principal, opened.id, contentV2);
    expect(
      refreshed?.contentId,
      "refresh updates contentId and idle clock"
    ).toBe(contentV2);

    clock += 4000;
    expect(
      bindings.resolve(principal, opened.id)?.contentId,
      "claimed binding survives past initial window when recently used"
    ).toBe(contentV2);

    clock += 5000;
    expect(
      bindings.resolve(principal, opened.id),
      "claimed binding expires after claimedIdleTtlMs of inactivity"
    ).toBeNull();
    expect(opened.signal.aborted, "idle-expired claimed binding aborted").toBe(
      true
    );

    const firstRuntime = bindings.open(
      { artifactId, contentId: contentV1, entry: "doc.md", mode: "write" },
      principal
    );
    clock += 2000;
    const retriedRuntime = bindings.open(
      { artifactId, contentId: contentV1, entry: "doc.md", mode: "write" },
      principal
    );
    expect(
      retriedRuntime.id,
      "retried open reuses active runtime binding instead of accumulating"
    ).toBe(firstRuntime.id);

    clock += 5000;
    const reopenedAfterIdle = bindings.open(
      { artifactId, contentId: contentV1, entry: "doc.md", mode: "write" },
      principal
    );
    expect(
      firstRuntime.signal.aborted,
      "previous runtime binding expired after idle TTL"
    ).toBe(true);
    expect(
      reopenedAfterIdle.id,
      "open after idle expiry mints a fresh binding"
    ).not.toBe(firstRuntime.id);
  });
});
