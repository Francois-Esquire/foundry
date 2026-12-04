import { Artifacts, contentIdSchema } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorksApi } from "~/app/api/client";
import { EditorBindings } from "~/main/artifacts/bindings";
import { MemoryEditorPreferenceStore } from "~/main/artifacts/editor-preferences";
import type { EditorRegistration } from "~/main/artifacts/editors";
import { EditorResolver } from "~/main/artifacts/resolver";
import { WorksArtifacts } from "~/main/artifacts/service";
import { fakeApi, openFakeVault } from "../helpers/fake-api";
import { renderApp } from "../helpers/render-app";

vi.mock(
  "~/app/modules/module-code",
  () => import("../helpers/mock-module-source")
);
vi.mock(
  "~/app/modules/module-tree",
  () => import("../helpers/mock-module-source")
);

const active = vi.hoisted(() => ({ api: undefined as WorksApi | undefined }));
vi.mock("~/app/api/client", () => ({ worksApi: () => active.api }));

const PREVIEW_LINE_PATTERN = /- Run validate/;
const DOCUMENTS_EDITOR_OPTION = /Documents/i;
const OPENED_SHEETS_ROUTE =
  /^\/m\/mod-sheets\?binding=[^&]+&view=editor&release=cnt-sheets-1$/;
const OPENED_DOCS_ROUTE =
  /^\/m\/mod-docs\?binding=[^&]+&view=editor&release=cnt-docs-1$/;

let service: WorksArtifacts;
let availableEditors: EditorRegistration[];
let preferences: MemoryEditorPreferenceStore;

beforeEach(async () => {
  const substrate = new Artifacts({ store: new MemoryArtifactStore() });
  service = new WorksArtifacts(substrate);
  availableEditors = [];
  preferences = new MemoryEditorPreferenceStore();
  const editors = new EditorResolver({
    artifacts: substrate,
    bindings: new EditorBindings(),
    discover: () => Promise.resolve(availableEditors),
    preferences,
  });
  active.api = fakeApi(await openFakeVault(), undefined, {
    artifacts: service,
    editors,
  });
});

afterEach(cleanup);

describe("Artifacts explorer and inspector", () => {
  it("lists, searches, filters, creates, inspects, edits, archives, restores, and deletes artifacts", async () => {
    await service.create({
      description: "Architecture notes",
      mime: "text/markdown",
      name: "Design Spec",
      text: "# Design Spec\n\nCloud-ready local-first artifacts.\n",
    });
    await service.create({
      mime: "application/json",
      name: "Config Snapshot",
      text: '{"mode":"local"}',
    });

    renderApp("/artifacts");

    expect(
      await screen.findByRole("heading", { level: 1, name: "Artifacts" })
    ).toBeDefined();
    expect(await screen.findByText("Design Spec")).toBeDefined();
    expect(screen.getByText("Architecture notes")).toBeDefined();
    expect(screen.getByText("Config Snapshot")).toBeDefined();

    const search = screen.getByLabelText("Search artifacts");
    fireEvent.change(search, { target: { value: "Design" } });
    await waitFor(() => {
      expect(screen.queryByText("Config Snapshot")).toBeNull();
      expect(screen.getByText("Design Spec")).toBeDefined();
    });
    fireEvent.change(search, { target: { value: "" } });
    expect(await screen.findByText("Config Snapshot")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "New artifact" }));
    const dialog = await screen.findByRole("dialog", { name: "New artifact" });
    fireEvent.change(within(dialog).getByLabelText("Name"), {
      target: { value: "Release Checklist" },
    });
    fireEvent.change(within(dialog).getByLabelText("Description"), {
      target: { value: "Pre-launch steps" },
    });
    fireEvent.change(
      within(dialog).getByLabelText("Initial content (optional)"),
      {
        target: { value: "- Run validate\n- Tag release\n" },
      }
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Create artifact" })
    );

    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "Release Checklist",
      })
    ).toBeDefined();
    expect(screen.getByText("release-checklist.md")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByText(PREVIEW_LINE_PATTERN)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Hide preview" }));

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Launch Checklist" },
    });
    fireEvent.change(screen.getByLabelText("Description"), {
      target: { value: "Updated launch checklist" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save details" }));
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "Launch Checklist",
      })
    ).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    expect(
      await screen.findByRole("button", { name: "Restore" })
    ).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    expect(
      await screen.findByRole("button", { name: "Archive" })
    ).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const confirm = await screen.findByRole("dialog", {
      name: "Delete artifact",
    });
    fireEvent.click(
      within(confirm).getByRole("button", { name: "Delete permanently" })
    );

    expect(
      await screen.findByRole("heading", { level: 1, name: "Artifacts" })
    ).toBeDefined();
    await waitFor(() => {
      expect(screen.queryByText("Launch Checklist")).toBeNull();
    });
  });

  it("paginates past 50 items and lists archived artifacts even behind 55 active items", async () => {
    for (let index = 1; index <= 55; index += 1) {
      await service.create({
        mime: "text/plain",
        name: `Active Note ${String(index).padStart(2, "0")}`,
      });
    }
    const oldItem = await service.create({
      mime: "text/plain",
      name: "Archived Tail",
    });
    await service.archive(oldItem.id);

    renderApp("/artifacts");
    expect(await screen.findByText("Active Note 01")).toBeDefined();
    expect(screen.queryByText("Active Note 55")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Active Note 55")).toBeDefined();

    fireEvent.mouseDown(screen.getByRole("tab", { name: "Archived" }), {
      button: 0,
    });
    expect(await screen.findByText("Archived Tail")).toBeDefined();
  });

  it("preserves unsaved MetadataEditor typing across background updates", async () => {
    const item = await service.create({
      description: "Initial description",
      mime: "text/markdown",
      name: "Draft Doc",
    });

    renderApp(`/artifacts/${encodeURIComponent(item.id)}`);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Draft Doc" })
    ).toBeDefined();

    const nameInput = screen.getByLabelText("Name") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Unsaved Title" } });

    await service.update(item.id, { description: "External description" });

    await waitFor(() => {
      expect(
        (screen.getByLabelText("Description") as HTMLInputElement).value
      ).toBe("External description");
    });
    expect(nameInput.value).toBe("Unsaved Title");
  });

  it("opens directly with a single editor, lets users pick and remember a default, and reports when no editor is installed", async () => {
    await service.create({
      filename: "budget.workbook.json",
      mime: "application/vnd.foundry.workbook+json",
      name: "Budget",
      text: '{"cells":{}}',
    });
    const doc = await service.create({
      mime: "text/markdown",
      name: "Spec",
      text: "# Spec\n",
    });
    const raw = await service.create({
      filename: "blob.bin",
      mime: "application/octet-stream",
      name: "Binary Blob",
      text: "raw",
    });

    availableEditors = [
      {
        mimeTypes: ["application/vnd.foundry.workbook+json"],
        mode: "write",
        moduleId: "mod-sheets",
        moduleName: "Sheets",
        release: contentIdSchema.parse("cnt-sheets-1"),
        view: "editor",
        viewTitle: "Sheets",
      },
      {
        mimeTypes: ["text/markdown"],
        mode: "write",
        moduleId: "mod-docs",
        moduleName: "Documents",
        release: contentIdSchema.parse("cnt-docs-1"),
        view: "editor",
        viewTitle: "Documents",
      },
      {
        mimeTypes: ["text/markdown"],
        mode: "read",
        moduleId: "mod-notes",
        moduleName: "Notes",
        release: contentIdSchema.parse("cnt-notes-1"),
        view: "reader",
        viewTitle: "Reader",
      },
    ];

    let currentPath = "";
    renderApp("/artifacts", {
      onLocation: (location) => {
        currentPath = location;
      },
    });

    expect(await screen.findByText("Budget")).toBeDefined();
    const budgetCard = screen.getByText("Budget").closest("li");
    if (!budgetCard) {
      throw new Error("Expected Budget card");
    }
    fireEvent.click(within(budgetCard).getByRole("button", { name: "Open" }));
    await waitFor(() => {
      expect(currentPath, "single editor navigates directly").toMatch(
        OPENED_SHEETS_ROUTE
      );
    });

    cleanup();
    currentPath = "";
    renderApp(`/artifacts/${encodeURIComponent(doc.id)}`, {
      onLocation: (location) => {
        currentPath = location;
      },
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Spec" })
    ).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    const chooser = await screen.findByRole("dialog", {
      name: "Open Spec with",
    });
    fireEvent.click(
      within(chooser).getByLabelText("Always open Markdown with this editor")
    );
    fireEvent.click(
      within(chooser).getByRole("button", { name: DOCUMENTS_EDITOR_OPTION })
    );
    await waitFor(() => {
      expect(currentPath, "chosen editor opens and remembers default").toMatch(
        OPENED_DOCS_ROUTE
      );
    });

    cleanup();
    currentPath = "";
    renderApp(`/artifacts/${encodeURIComponent(doc.id)}`, {
      onLocation: (location) => {
        currentPath = location;
      },
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Spec" })
    ).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => {
      expect(
        currentPath,
        "remembered default opens directly without showing chooser"
      ).toMatch(OPENED_DOCS_ROUTE);
    });
    expect(screen.queryByRole("dialog")).toBeNull();

    cleanup();
    availableEditors = availableEditors.filter(
      (editor) => editor.moduleId !== "mod-docs"
    );
    renderApp(`/artifacts/${encodeURIComponent(doc.id)}`);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Spec" })
    ).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Open with…" }));
    const staleChooser = await screen.findByRole("dialog", {
      name: "Open Spec with",
    });
    expect(
      within(staleChooser).getByText("Saved default unavailable")
    ).toBeDefined();
    fireEvent.click(
      within(staleChooser).getByRole("button", { name: "Clear default" })
    );
    await waitFor(() => {
      const refreshedChooser = screen.getByRole("dialog", {
        name: "Open Spec with",
      });
      expect(
        within(refreshedChooser).queryByRole("button", {
          name: "Clear default",
        })
      ).toBeNull();
    });
    expect(await preferences.get("text/markdown")).toBeNull();

    cleanup();
    renderApp(`/artifacts/${encodeURIComponent(raw.id)}`);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Binary Blob" })
    ).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    const missing = await screen.findByRole("dialog", {
      name: "No editor available",
    });
    expect(
      within(missing).getByRole("link", { name: "Browse Modules" })
    ).toBeDefined();
  });

  it("ignores deferred open responses and aborts in-flight requests after unmount", async () => {
    const workbook = await service.create({
      filename: "budget.workbook.json",
      mime: "application/vnd.foundry.workbook+json",
      name: "Deferred Budget",
      text: '{"cells":{}}',
    });
    availableEditors = [
      {
        mimeTypes: ["application/vnd.foundry.workbook+json"],
        mode: "write",
        moduleId: "mod-sheets",
        moduleName: "Sheets",
        release: contentIdSchema.parse("cnt-sheets-1"),
        view: "editor",
        viewTitle: "Sheets",
      },
    ];

    const deferred = Promise.withResolvers<unknown>();
    const settled = Promise.withResolvers<void>();
    let observedSignal: AbortSignal | undefined;
    const baseApi = active.api;
    if (!baseApi) {
      throw new Error("Expected active api");
    }
    const realArtifacts = baseApi.artifacts;
    const realOpen = realArtifacts.open;
    const wrappedOpen = new Proxy(realOpen, {
      get(target, prop, receiver) {
        if (prop === "call") {
          return (
            input: Parameters<typeof realOpen.call>[0],
            options?: Parameters<typeof realOpen.call>[1]
          ) => {
            observedSignal = options?.signal;
            return deferred.promise
              .then(() => realOpen.call(input, options))
              .finally(() => {
                settled.resolve();
              });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const wrappedArtifacts = new Proxy(realArtifacts, {
      get(target, prop, receiver) {
        if (prop === "open") {
          return wrappedOpen;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    active.api = new Proxy(baseApi, {
      get(target, prop, receiver) {
        if (prop === "artifacts") {
          return wrappedArtifacts;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    let currentPath = "";
    const rendered = renderApp(
      `/artifacts/${encodeURIComponent(workbook.id)}`,
      {
        onLocation: (location) => {
          currentPath = location;
        },
      }
    );
    expect(
      await screen.findByRole("heading", { level: 1, name: "Deferred Budget" })
    ).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => {
      expect(observedSignal).toBeDefined();
    });
    expect(observedSignal?.aborted).toBe(false);

    fireEvent.click(screen.getByRole("link", { name: "Settings" }));
    await waitFor(() => {
      expect(currentPath).toBe("/settings");
    });
    expect(observedSignal?.aborted).toBe(true);

    deferred.resolve(undefined);
    await settled.promise;
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      currentPath,
      "deferred open after unmount does not navigate to editor"
    ).toBe("/settings");

    rendered.unmount();
  });
});
