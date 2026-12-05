import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  moduleCapabilityScope,
  moduleInstallationPrincipal,
} from "@foundry/modules";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorksApi } from "~/app/api/client";
import { APPROVAL_ARM_DELAY_MS } from "~/app/approvals/approval-card";
import type { EditorStateConnect } from "~/app/modules/editor-state";
import { ModuleApprovals } from "~/main/gateway/approvals";
import { ModuleBuilds } from "~/main/modules/builds/controller";
import { ModuleSessions } from "~/main/modules/runtime/controller";
import { moduleInstallationId } from "~/main/modules/runtime/installation";
import { fakeApi, openFakeVault } from "../helpers/fake-api";
import { inlineExecution } from "../helpers/inline-execution";
import { installedProcess } from "../helpers/installed-programs";
import { successfulBuildRuntime } from "../helpers/module-build";
import { renderApp } from "../helpers/render-app";

const client = vi.hoisted(() => ({ api: undefined as WorksApi | undefined }));

vi.mock("~/app/api/client", () => ({ worksApi: () => client.api }));

const directories: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  client.api = undefined;
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true }))
  );
});

function connectRenderedFrame(iframe: HTMLIFrameElement) {
  const postMessage = vi.fn();
  Object.defineProperty(iframe, "contentWindow", {
    configurable: true,
    value: { postMessage },
  });
  fireEvent.load(iframe);
  const lastCall = postMessage.mock.calls.at(-1);
  if (!lastCall) {
    throw new Error("Expected editor-state connect message from ModuleAppPage");
  }
  const [message, origin, transfer] = lastCall as [
    EditorStateConnect,
    string,
    MessagePort[],
  ];
  const [port] = transfer;
  if (!port) {
    throw new Error("Expected transferred MessagePort");
  }
  return { message, origin, port, window: { postMessage } };
}

function flushMessagePorts(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(undefined);
  });
}

describe("ApprovalDock and host waiting notice", () => {
  it("routes docked vs undocked approvals to exactly one surface, shields the iframe with focus restore, guards clickjacking, ignores forged iframe messages, and posts read-only waiting notices", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "works-approval-dock-"));
    directories.push(root);
    const host = installedProcess(
      new MemoryArtifactStore(),
      inlineExecution,
      root
    );

    const docsMod = await host.library.create("Docs Editor");
    const docsVersion = await host.release(docsMod.id, "0.1.0", {
      capabilities: [],
      views: { editor: { path: "/editor", title: "Docs editor" } },
    });
    const bgMod = await host.library.create("Background Widget");
    const bgVersion = await host.release(bgMod.id, "0.1.0", {
      capabilities: [],
      views: { home: { path: "/", title: "Background Widget" } },
    });

    const docsWatch = host.sessions.watch(docsMod.id, docsVersion.contentId);
    const bgWatch = host.sessions.watch(bgMod.id, bgVersion.contentId);
    await docsWatch.next();
    await bgWatch.next();

    let startCount = 0;
    const uiSessions = new ModuleSessions({
      execution: inlineExecution,
      library: host.library,
      runtime: {
        revoked: () => undefined,
        shutdown: () => Promise.resolve(),
        start: async () => {
          startCount += 1;
          return {
            close: () => Promise.resolve(),
            origin: `http://127.0.0.1:${32_000 + startCount}`,
          };
        },
      },
    });
    const builds = new ModuleBuilds({
      execution: inlineExecution,
      library: host.library,
      runtime: successfulBuildRuntime,
    });
    const approvals = new ModuleApprovals({
      execution: inlineExecution,
      library: host.library,
      store: host.modules,
    });
    const resolveSpy = vi.spyOn(approvals, "resolve");

    client.api = fakeApi(await openFakeVault(), host.library, {
      approvals,
      builds,
      sessions: uiSessions,
    });

    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ["setTimeout", "clearTimeout"],
    });

    renderApp(
      `/m/${encodeURIComponent(docsMod.id)}?binding=binding-1&view=editor&release=${encodeURIComponent(docsVersion.contentId)}`
    );

    const iframe = (await screen.findByTitle(
      "Docs editor"
    )) as HTMLIFrameElement;
    const connection = connectRenderedFrame(iframe);
    const waitingNotices: unknown[] = [];
    connection.port.onmessage = (event: MessageEvent) => {
      waitingNotices.push(event.data);
    };

    const manageLink = screen.getByRole("link", { name: "Manage module" });
    manageLink.focus();
    expect(document.activeElement, "initial focus on host link").toBe(
      manageLink
    );
    expect(screen.queryByTestId("approval-dock")).toBeNull();
    expect(screen.queryByTestId("approval-iframe-shield")).toBeNull();
    expect(iframe.inert, "iframe interactive before pending approval").toBe(
      false
    );

    const docsPrincipal = moduleInstallationPrincipal(
      moduleInstallationId(docsMod.id)
    );
    const bgPrincipal = moduleInstallationPrincipal(
      moduleInstallationId(bgMod.id)
    );
    const docsPending = await host.modules.authorization.request({
      holder: { kind: "exact", principal: docsPrincipal },
      reason: "Run a sweeping document edit",
      requestedBy: docsPrincipal,
      scope: moduleCapabilityScope({
        capability: "works.agents.run",
        constraintsDigest: "digest-docs",
        version: 1,
      }),
    });
    const bgPending = await host.modules.authorization.request({
      holder: { kind: "exact", principal: bgPrincipal },
      reason: "Send background desktop alert",
      requestedBy: bgPrincipal,
      scope: moduleCapabilityScope({
        capability: "works.desktop.notify",
        constraintsDigest: "digest-bg",
        version: 1,
      }),
    });

    const nextDocsPending = await host.modules.authorization.request({
      holder: { kind: "exact", principal: docsPrincipal },
      reason: "Read document selection",
      requestedBy: docsPrincipal,
      scope: moduleCapabilityScope({
        capability: "works.desktop.clipboard.read",
        constraintsDigest: "digest-docs-next",
        version: 1,
      }),
    });

    const dock = await screen.findByTestId("approval-dock");
    const dockRegion = within(dock).getByRole("region", {
      name: "Capability approval request",
    });

    const shield = screen.getByTestId("approval-iframe-shield");
    expect(
      dock.parentElement,
      "ApprovalDock shares the relative module viewport container with iframe and shield"
    ).toBe(iframe.parentElement);
    expect(shield.parentElement).toBe(iframe.parentElement);
    expect(dock.className).toContain("absolute");
    expect(dock.className).toContain("pointer-events-none");
    expect(dockRegion.className).toContain("pointer-events-auto");

    expect(
      screen.getAllByRole("region", {
        name: "Capability approval request",
      }),
      "only the docked approval card is visible while dock is active (corner prompt suppressed)"
    ).toHaveLength(1);
    expect(
      within(dock).getByText("Docs Editor requests permission")
    ).toBeDefined();
    expect(within(dock).getByText("works.agents.run@1")).toBeDefined();
    expect(
      screen.queryByText("Background Widget requests permission"),
      "undocked background approval is deferred until dock clears"
    ).toBeNull();

    expect(
      shield,
      "translucent shield covers iframe while approval is pending"
    ).toBeDefined();
    expect(iframe.inert, "iframe is inert while approval is pending").toBe(
      true
    );
    await waitFor(() => {
      expect(document.activeElement, "focus moves into dock container").toBe(
        dockRegion
      );
    });

    await waitFor(() => {
      expect(
        waitingNotices,
        "iframe receives foundry.approvals/waiting notice"
      ).toContainEqual({
        capabilities: ["works.agents.run", "works.desktop.clipboard.read"],
        type: "foundry.approvals/waiting",
        version: 1,
      });
    });

    const allowOnceButton = within(dock).getByRole("button", {
      name: "Allow once",
    });
    expect(dockRegion.getAttribute("data-armed")).toBe("false");
    fireEvent.pointerMove(dockRegion);
    fireEvent.keyDown(dockRegion, { key: "Enter" });
    expect(
      dockRegion.getAttribute("data-armed"),
      "pointermove and keydown before dwell do not arm"
    ).toBe("false");
    fireEvent.pointerDown(allowOnceButton);
    fireEvent.focus(allowOnceButton);
    fireEvent.pointerUp(allowOnceButton);
    fireEvent.click(allowOnceButton);
    expect(
      resolveSpy,
      "blind click before dwell does not resolve grant"
    ).not.toHaveBeenCalled();
    expect(
      (await host.modules.authorization.getGrant(docsPending.id))?.state
    ).toBe("pending");

    connection.port.postMessage({
      decision: "always",
      grantId: docsPending.id,
      type: "foundry.approvals/resolve",
      version: 1,
    });
    connection.port.postMessage({
      capabilities: [],
      type: "foundry.approvals/waiting",
      version: 1,
    });
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          decision: "always",
          grantId: docsPending.id,
          type: "foundry.approvals/resolve",
          version: 1,
        },
        origin: connection.origin,
        source: connection.window as never,
      })
    );
    await flushMessagePorts();
    expect(
      resolveSpy,
      "forged iframe messages never trigger approval resolution"
    ).not.toHaveBeenCalled();
    expect(
      (await host.modules.authorization.getGrant(docsPending.id))?.state
    ).toBe("pending");

    act(() => {
      vi.advanceTimersByTime(APPROVAL_ARM_DELAY_MS);
    });
    expect(
      dockRegion.getAttribute("data-armed"),
      "dwell alone does not arm without fresh pointer movement"
    ).toBe("false");
    fireEvent.pointerMove(dockRegion);
    expect(dockRegion.getAttribute("data-armed")).toBe("true");
    fireEvent.click(allowOnceButton);

    await waitFor(() => {
      expect(within(dock).getByText("Read document selection")).toBeDefined();
    });
    const nextRegion = within(dock).getByRole("region", {
      name: "Capability approval request",
    });
    await waitFor(() => {
      expect(document.activeElement, "next queued card receives focus").toBe(
        nextRegion
      );
    });
    act(() => {
      vi.advanceTimersByTime(APPROVAL_ARM_DELAY_MS);
    });
    fireEvent.pointerMove(nextRegion);
    fireEvent.click(within(nextRegion).getByRole("button", { name: "Deny" }));
    await waitFor(() => {
      expect(screen.queryByTestId("approval-dock")).toBeNull();
    });
    expect(
      (await host.modules.authorization.getGrant(nextDocsPending.id))?.state
    ).toBe("denied");
    expect(
      await host.modules.authorization.getGrant(docsPending.id),
      "docs grant approved once"
    ).toMatchObject({
      state: "active",
      usesRemaining: 1,
    });
    expect(
      screen.queryByTestId("approval-iframe-shield"),
      "iframe shield removed after dock clears"
    ).toBeNull();
    expect(iframe.inert, "iframe interactive again after dock clears").toBe(
      false
    );
    await waitFor(() => {
      expect(
        document.activeElement,
        "focus restores cleanly to prior host element"
      ).toBe(manageLink);
    });

    await waitFor(() => {
      expect(
        waitingNotices.at(-1),
        "iframe receives empty waiting notice when approvals clear"
      ).toEqual({
        capabilities: [],
        type: "foundry.approvals/waiting",
        version: 1,
      });
    });

    const cornerRegion = await screen.findByRole("region", {
      name: "Capability approval request",
    });
    expect(
      within(cornerRegion).getByText("Background Widget requests permission")
    ).toBeDefined();
    fireEvent.keyDown(cornerRegion, { key: "Tab" });
    expect(cornerRegion.getAttribute("data-armed")).toBe("false");

    act(() => {
      vi.advanceTimersByTime(APPROVAL_ARM_DELAY_MS);
    });
    const cornerDenyButton = within(cornerRegion).getByRole("button", {
      name: "Deny",
    });
    fireEvent.focus(cornerDenyButton);
    expect(cornerRegion.getAttribute("data-armed")).toBe("true");
    fireEvent.click(cornerDenyButton);

    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "Capability approval request" })
      ).toBeNull();
    });
    expect(
      (await host.modules.authorization.getGrant(bgPending.id))?.state
    ).toBe("denied");

    connection.port.close();
    await docsWatch.return();
    await bgWatch.return();
    await uiSessions.shutdown();
    await host.sessions.shutdown();
  });
});
