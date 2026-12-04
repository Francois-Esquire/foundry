import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  moduleCapabilityScope,
  moduleInstallationPrincipal,
} from "@foundry/modules";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorksApi } from "~/app/api/client";
import { ApprovalPrompt } from "~/app/approvals/approval-prompt";
import { ModuleApprovals } from "~/main/gateway/approvals";
import { moduleInstallationId } from "~/main/modules/runtime/installation";
import { fakeApi, openFakeVault } from "../helpers/fake-api";
import { inlineExecution } from "../helpers/inline-execution";
import { installedProcess } from "../helpers/installed-programs";

const client = vi.hoisted(() => ({ api: undefined as WorksApi | undefined }));

vi.mock("~/app/api/client", () => ({ worksApi: () => client.api }));

const directories: string[] = [];

afterEach(async () => {
  cleanup();
  client.api = undefined;
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true }))
  );
});

describe("ApprovalPrompt", () => {
  it("streams queued module approval requests and resolves decisions through oRPC", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "works-approval-ui-"));
    directories.push(root);
    const host = installedProcess(
      new MemoryArtifactStore(),
      inlineExecution,
      root
    );
    const created = await host.library.create("Weather Widget");
    const version = await host.release(created.id, "0.1.0", {
      capabilities: [],
    });
    const open = host.sessions.watch(created.id, version.contentId);
    await open.next();

    const approvals = new ModuleApprovals({
      execution: inlineExecution,
      library: host.library,
      store: host.modules,
    });
    client.api = fakeApi(await openFakeVault(), host.library, { approvals });

    render(<ApprovalPrompt />);
    expect(
      screen.queryByRole("region", { name: "Capability approval request" })
    ).toBeNull();

    const principal = moduleInstallationPrincipal(
      moduleInstallationId(created.id)
    );
    const first = await host.modules.authorization.request({
      holder: { kind: "exact", principal },
      reason: "Send desktop notification",
      requestedBy: principal,
      scope: moduleCapabilityScope({
        capability: "works.desktop.notify",
        constraintsDigest: "digest",
        version: 1,
      }),
    });
    const second = await host.modules.authorization.request({
      holder: { kind: "exact", principal },
      reason: "Read clipboard text",
      requestedBy: principal,
      scope: moduleCapabilityScope({
        capability: "works.desktop.clipboard.read",
        constraintsDigest: "digest",
        version: 1,
      }),
    });

    const region = await screen.findByRole("region", {
      name: "Capability approval request",
    });
    expect(
      screen.getByText("Weather Widget requests permission")
    ).toBeDefined();
    expect(screen.getByText("works.desktop.notify@1")).toBeDefined();
    expect(screen.getByText("Send desktop notification")).toBeDefined();
    await waitFor(() => {
      expect(screen.getByText("1 of 2")).toBeDefined();
    });

    // Clickjacking guard: blind click before pointer movement or keyboard navigation lands harmlessly
    expect(region.getAttribute("data-armed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    expect((await host.modules.authorization.getGrant(first.id))?.state).toBe(
      "pending"
    );

    fireEvent.pointerMove(region);
    expect(region.getAttribute("data-armed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));

    await waitFor(() => {
      expect(screen.getByText("works.desktop.clipboard.read@1")).toBeDefined();
    });
    expect(screen.queryByText("1 of 2")).toBeNull();
    expect(region.getAttribute("data-armed")).toBe("false");
    expect(await host.modules.authorization.getGrant(first.id)).toMatchObject({
      state: "active",
      usesRemaining: 1,
    });

    // A failed resolve shows an error on the current grant and clears when advancing
    const third = await host.modules.authorization.request({
      holder: { kind: "exact", principal },
      reason: "Write clipboard text",
      requestedBy: principal,
      scope: moduleCapabilityScope({
        capability: "works.desktop.clipboard.write",
        constraintsDigest: "digest",
        version: 1,
      }),
    });
    await waitFor(() => {
      expect(screen.getByText("1 of 2")).toBeDefined();
    });

    const originalResolve = approvals.resolve.bind(approvals);
    let failOnce = true;
    vi.spyOn(approvals, "resolve").mockImplementation((input) => {
      if (failOnce) {
        failOnce = false;
        return Promise.reject(new Error("Temporary conflict"));
      }
      return originalResolve(input);
    });

    fireEvent.pointerMove(region);
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe("Temporary conflict");
    });

    // Retrying succeeds and the next prompt does not inherit the stale error
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() => {
      expect(screen.getByText("works.desktop.clipboard.write@1")).toBeDefined();
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(region.getAttribute("data-armed")).toBe("false");
    expect((await host.modules.authorization.getGrant(second.id))?.state).toBe(
      "denied"
    );

    // Keyboard navigation arms the next request immediately
    const denyButton = screen.getByRole("button", { name: "Deny" });
    fireEvent.focus(denyButton);
    expect(region.getAttribute("data-armed")).toBe("true");
    fireEvent.click(denyButton);

    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "Capability approval request" })
      ).toBeNull();
    });
    expect((await host.modules.authorization.getGrant(third.id))?.state).toBe(
      "denied"
    );

    await open.return();
    await host.sessions.shutdown();
  });
});
