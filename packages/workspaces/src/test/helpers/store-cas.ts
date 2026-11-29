import { WorkspaceConflictError } from "@foundry/workspaces";
import type { WorkspaceStore } from "@foundry/workspaces/store";
import { describe, expect, test } from "vitest";
import {
  fileEntry as fileRecord,
  registration as hostWorkspace,
  newRoot,
  newWorkspaceId,
  otherSourceWorkspace,
  seed,
} from "./records";

type Open = () =>
  | ((scope: string) => WorkspaceStore)
  | Promise<(scope: string) => WorkspaceStore>;

const SCOPE = "workspaces";

export function describeCas(open: Open, transactions: boolean): void {
  describe("compare-and-swap preconditions", () => {
    test("createOnly inserts once and rejects duplicate id, path, or sourceId", async () => {
      const store = (await open())(SCOPE);
      const path = newRoot("cas-create");
      const first = otherSourceWorkspace("src-cas-1", path);
      const firstFile = fileRecord(first.id, { path: "a.md" });

      await store.commit({
        createOnly: true,
        putEntries: [firstFile],
        workspace: first,
      });

      const sameId = hostWorkspace({
        id: first.id,
        path: newRoot("cas-same-id"),
      });
      await expect(
        store.commit({
          createOnly: true,
          putEntries: [fileRecord(sameId.id, { path: "b.md" })],
          workspace: sameId,
        })
      ).rejects.toBeInstanceOf(WorkspaceConflictError);

      const samePath = otherSourceWorkspace("src-cas-2", path);
      await expect(
        store.commit({
          createOnly: true,
          putEntries: [fileRecord(samePath.id, { path: "c.md" })],
          workspace: samePath,
        })
      ).rejects.toBeInstanceOf(WorkspaceConflictError);

      const sameSourceId = otherSourceWorkspace(
        "src-cas-1",
        newRoot("cas-same-source")
      );
      await expect(
        store.commit({
          createOnly: true,
          putEntries: [fileRecord(sameSourceId.id, { path: "d.md" })],
          workspace: sameSourceId,
        })
      ).rejects.toBeInstanceOf(WorkspaceConflictError);

      expect(await store.getWorkspace(first.id)).toEqual(first);
      expect(await store.listEntries(first.id)).toEqual([firstFile]);
      expect(await store.getWorkspace(samePath.id)).toBeNull();
      expect(await store.getWorkspace(sameSourceId.id)).toBeNull();
    });

    test("expectedRevision guards saves against stale writes and missing workspaces", async () => {
      const store = (await open())(SCOPE);
      const workspace = hostWorkspace({ path: newRoot("cas-save") });
      const file = fileRecord(workspace.id, { path: "a.md" });
      await seed(store, workspace, [file]);

      const nextRevision = workspace.revision + 1;
      const updated = {
        ...workspace,
        name: "v2",
        revision: nextRevision,
        updatedAt: workspace.updatedAt + 1000,
      };
      const added = fileRecord(workspace.id, { path: "b.md" });

      await store.commit({
        expectedRevision: workspace.revision,
        putEntries: [added],
        workspace: updated,
      });

      expect(await store.getWorkspace(workspace.id)).toEqual(updated);
      expect(await store.listEntries(workspace.id)).toEqual([file, added]);

      const stale = {
        ...updated,
        name: "stale",
        revision: nextRevision + 1,
        updatedAt: updated.updatedAt + 1000,
      };
      await expect(
        store.commit({
          deleteEntries: [file.id],
          expectedRevision: workspace.revision,
          putEntries: [fileRecord(workspace.id, { path: "c.md" })],
          workspace: stale,
        })
      ).rejects.toBeInstanceOf(WorkspaceConflictError);

      expect(await store.getWorkspace(workspace.id)).toEqual(updated);
      expect(await store.listEntries(workspace.id)).toEqual([file, added]);

      const absent = hostWorkspace({ path: newRoot("cas-absent") });
      await expect(
        store.commit({
          expectedRevision: absent.revision,
          workspace: absent,
        })
      ).rejects.toBeInstanceOf(WorkspaceConflictError);
      expect(await store.getWorkspace(absent.id)).toBeNull();
    });

    test("expectedRevision guards removals against stale deletes and missing workspaces", async () => {
      const store = (await open())(SCOPE);
      const workspace = hostWorkspace({ path: newRoot("cas-remove") });
      const file = fileRecord(workspace.id, { path: "a.md" });
      await seed(store, workspace, [file]);

      await expect(
        store.commit({
          expectedRevision: workspace.revision + 1,
          removeWorkspace: workspace.id,
        })
      ).rejects.toBeInstanceOf(WorkspaceConflictError);

      expect(await store.getWorkspace(workspace.id)).toEqual(workspace);
      expect(await store.listEntries(workspace.id)).toEqual([file]);

      await store.commit({
        expectedRevision: workspace.revision,
        removeWorkspace: workspace.id,
      });

      expect(await store.getWorkspace(workspace.id)).toBeNull();
      expect(await store.listEntries(workspace.id)).toEqual([]);

      await expect(
        store.commit({
          expectedRevision: workspace.revision,
          removeWorkspace: newWorkspaceId(),
        })
      ).rejects.toBeInstanceOf(WorkspaceConflictError);
    });

    test("rejects combining createOnly with expectedRevision and invalid revisions", async () => {
      const store = (await open())(SCOPE);
      const workspace = hostWorkspace({ path: newRoot("cas-invalid") });

      await expect(
        store.commit({
          createOnly: true,
          expectedRevision: workspace.revision,
          workspace,
        })
      ).rejects.toThrow(RangeError);
      for (const badRevision of [-1, 1.5, Number.NaN]) {
        await expect(
          store.commit({
            expectedRevision: badRevision,
            workspace,
          })
        ).rejects.toThrow(RangeError);
      }
      expect(await store.getWorkspace(workspace.id)).toBeNull();
    });

    test.runIf(transactions)(
      "enforces CAS preconditions inside transaction views",
      async ({ skip }) => {
        const store = (await open())(SCOPE);
        if (store.transaction === undefined) {
          return skip();
        }
        const workspace = hostWorkspace({ path: newRoot("cas-tx") });
        await seed(store, workspace);

        await expect(
          store.transaction(async (view) => {
            await view.commit({
              expectedRevision: workspace.revision + 1,
              workspace: { ...workspace, name: "nope" },
            });
          })
        ).rejects.toBeInstanceOf(WorkspaceConflictError);

        expect(await store.getWorkspace(workspace.id)).toEqual(workspace);
      }
    );
  });
}
