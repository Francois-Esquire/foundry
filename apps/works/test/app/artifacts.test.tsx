import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorksApi } from "~/app/api/client";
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

let service: WorksArtifacts;

beforeEach(async () => {
  const substrate = new Artifacts({ store: new MemoryArtifactStore() });
  service = new WorksArtifacts(substrate);
  active.api = fakeApi(await openFakeVault(), undefined, {
    artifacts: service,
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
});
