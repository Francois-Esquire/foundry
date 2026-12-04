import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useCallback, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorksApi } from "~/app/api/client";
import { Dialog } from "~/app/components/dialog";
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

beforeEach(async () => {
  active.api = fakeApi(await openFakeVault());
});
afterEach(cleanup);

function rail() {
  return screen.getByRole("navigation", { name: "Main" });
}

function railLink(name: string) {
  return within(rail()).getByRole("link", { name });
}

async function createModule(name: string) {
  return await (active.api as WorksApi).modules.create.call({ name });
}

describe("rail navigation", () => {
  it("places Home above the Module shortcuts and Modules and Settings below", async () => {
    const module = await createModule("Shortcut");
    renderApp("/");
    await within(rail()).findByRole("link", { name: module.name });

    expect(
      within(rail())
        .getAllByRole("link")
        .map((link) => link.getAttribute("aria-label"))
    ).toEqual(["Home", "Artifacts", module.name, "Modules", "Settings"]);
    const shortcuts = within(rail()).getByRole("list", {
      name: "Module shortcuts",
    });
    expect(within(shortcuts).getAllByRole("link")).toEqual([
      railLink(module.name),
    ]);
    expect(railLink("Home").getAttribute("href")).toBe("/");
    expect(railLink("Artifacts").getAttribute("href")).toBe("/artifacts");
    expect(railLink("Modules").getAttribute("href")).toBe("/modules");
    expect(railLink("Settings").getAttribute("href")).toBe("/settings");
    expect(within(rail()).queryByRole("link", { name: "Manage modules" })).toBe(
      null
    );
  });

  it("marks the current destination, including a Module's management under Modules", async () => {
    const module = await createModule("Current");
    renderApp(`/modules/${module.id}`);
    await screen.findByRole("region", { name: "Editor" });
    expect(railLink("Modules").getAttribute("aria-current")).toBe("page");
    expect(railLink("Home").getAttribute("aria-current")).toBeNull();
  });

  it("moves focus through the rail with the arrow, Home and End keys", async () => {
    const module = await createModule("Keyboard");
    renderApp("/");
    await within(rail()).findByRole("link", { name: module.name });

    railLink("Home").focus();
    fireEvent.keyDown(railLink("Home"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(railLink("Artifacts"));
    fireEvent.keyDown(railLink("Artifacts"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(railLink(module.name));
    fireEvent.keyDown(railLink(module.name), { key: "ArrowDown" });
    expect(document.activeElement).toBe(railLink("Modules"));
    fireEvent.keyDown(railLink("Modules"), { key: "End" });
    expect(document.activeElement).toBe(railLink("Settings"));
    fireEvent.keyDown(railLink("Settings"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(railLink("Home"));
    fireEvent.keyDown(railLink("Home"), { key: "ArrowUp" });
    expect(document.activeElement).toBe(railLink("Settings"));
    fireEvent.keyDown(railLink("Settings"), { key: "Home" });
    expect(document.activeElement).toBe(railLink("Home"));
    fireEvent.keyDown(railLink("Home"), { key: "a" });
    expect(document.activeElement).toBe(railLink("Home"));
  });

  it("opens destinations and Module shortcuts from the rail", async () => {
    const module = await createModule("Opened app");
    renderApp("/");

    fireEvent.click(railLink("Modules"));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Modules" })
    ).toBeDefined();

    fireEvent.click(railLink("Settings"));
    expect(
      screen.getByRole("heading", { level: 1, name: "Settings" })
    ).toBeDefined();
    expect(screen.getByRole("heading", { name: "Providers" })).toBeDefined();
    expect(screen.getByRole("heading", { name: "Integrations" })).toBeDefined();

    fireEvent.click(
      await within(rail()).findByRole("link", { name: module.name })
    );
    expect(
      (await screen.findByRole("link", { name: "Manage module" })).getAttribute(
        "href"
      )
    ).toBe(`/modules/${module.id}`);
    expect(railLink(module.name).getAttribute("aria-current")).toBe("page");

    fireEvent.click(railLink("Home"));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Your apps" })
    ).toBeDefined();
  });
});

function DialogHarness() {
  const [open, setOpen] = useState(false);
  const openDialog = useCallback(() => setOpen(true), []);
  const closeDialog = useCallback(() => setOpen(false), []);
  return (
    <>
      <button onClick={openDialog} type="button">
        Open dialog
      </button>
      {open ? (
        <Dialog
          description="Confirm the change."
          onClose={closeDialog}
          title="Example dialog"
        >
          <p>Dialog body</p>
        </Dialog>
      ) : null}
    </>
  );
}

describe("Dialog", () => {
  it("opens, renders its description, and returns focus when closed", async () => {
    render(<DialogHarness />);
    const trigger = screen.getByRole("button", { name: "Open dialog" });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "Example dialog" });
    expect(within(dialog).getByText("Confirm the change.")).toBeDefined();
    expect(within(dialog).getByText("Dialog body")).toBeDefined();

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
