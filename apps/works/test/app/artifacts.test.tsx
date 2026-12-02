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

let service: WorksArtifacts;

beforeEach(async () => {
  const substrate = new Artifacts({ store: new MemoryArtifactStore() });
  service = new WorksArtifacts(substrate);
  active.api = fakeApi(await openFakeVault(), undefined, {
    artifacts: service,
  });
});

afterEach(cleanup);

const PREVIEW_LINE_PATTERN = /- Run validate/;

describe("Artifacts explorer and inspector", () => {
  it("lists, searches, creates, inspects, edits, archives, restores, and deletes artifacts", async () => {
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

    // Explorer lists both active artifacts
    expect(
      await screen.findByRole("heading", { level: 1, name: "Artifacts" })
    ).toBeDefined();
    expect(await screen.findByText("Design Spec")).toBeDefined();
    expect(screen.getByText("Architecture notes")).toBeDefined();
    expect(screen.getByText("Config Snapshot")).toBeDefined();

    // Search filters list
    const search = screen.getByLabelText("Search artifacts");
    fireEvent.change(search, { target: { value: "Design" } });
    await waitFor(() => {
      expect(screen.queryByText("Config Snapshot")).toBeNull();
      expect(screen.getByText("Design Spec")).toBeDefined();
    });
    fireEvent.change(search, { target: { value: "" } });
    expect(await screen.findByText("Config Snapshot")).toBeDefined();

    // Create a new artifact via dialog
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

    // Navigates to detail view for the created artifact
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "Release Checklist",
      })
    ).toBeDefined();
    expect(screen.getByText("release-checklist.md")).toBeDefined();

    // Lazy on-demand file preview
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByText(PREVIEW_LINE_PATTERN)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Hide preview" }));

    // Rename & update description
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

    // Archive and restore
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    expect(
      await screen.findByRole("button", { name: "Restore" })
    ).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    expect(
      await screen.findByRole("button", { name: "Archive" })
    ).toBeDefined();

    // Delete with confirmation dialog
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const confirm = await screen.findByRole("dialog", {
      name: "Delete artifact",
    });
    fireEvent.click(
      within(confirm).getByRole("button", { name: "Delete permanently" })
    );

    // Redirects back to Explorer without the deleted item
    expect(
      await screen.findByRole("heading", { level: 1, name: "Artifacts" })
    ).toBeDefined();
    await waitFor(() => {
      expect(screen.queryByText("Launch Checklist")).toBeNull();
    });
  });
});
