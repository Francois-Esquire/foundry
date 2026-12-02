import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorksApi } from "~/app/api/client";
import { ModuleBuilds } from "~/main/modules/builds/controller";
import { ModuleSessions } from "~/main/modules/runtime/controller";
import { fakeApi, openFakeVault } from "../helpers/fake-api";
import { inlineExecution } from "../helpers/inline-execution";
import { publishStrict, successfulBuildRuntime } from "../helpers/module-build";
import { createModuleLibrary } from "../helpers/module-library";
import { renderApp } from "../helpers/render-app";
import { unrecordedSaves } from "../helpers/source-saves";

const MODULE_APP_ORIGIN = /^module-app:\/\//;

let api: WorksApi;
vi.mock("~/app/api/client", () => ({ worksApi: () => api }));

afterEach(cleanup);

describe("ModuleAppPage", () => {
  it("navigates away without false unsaved-changes prompts when the guest sends nothing, and reconnects cleanly on session replacement", async () => {
    const library = createModuleLibrary(new MemoryArtifactStore(), {
      saves: unrecordedSaves,
    });
    const created = await library.create("Silent guest app");
    const version = await publishStrict(library, created.id, "0.1.0", {
      capabilities: [],
      views: { home: { path: "/", title: "Silent guest app" } },
    });

    let startCount = 0;
    const sessions = new ModuleSessions({
      execution: inlineExecution,
      library,
      runtime: {
        revoked: () => undefined,
        shutdown: () => Promise.resolve(),
        start: async () => {
          startCount += 1;
          return {
            close: () => Promise.resolve(),
            origin: `http://127.0.0.1:${30_000 + startCount}`,
          };
        },
      },
    });

    const builds = new ModuleBuilds({
      execution: inlineExecution,
      library,
      runtime: successfulBuildRuntime,
    });
    api = fakeApi(await openFakeVault(), library, { builds, sessions });

    let currentPath = "";
    renderApp(
      `/m/${encodeURIComponent(created.id)}?binding=tok-123&release=${encodeURIComponent(version.contentId)}`,
      {
        onLocation: (location) => {
          currentPath = location;
        },
      }
    );

    let firstSrc = "";
    await waitFor(() => {
      const frame = screen.getByTitle("Silent guest app") as HTMLIFrameElement;
      expect(frame.src).toMatch(MODULE_APP_ORIGIN);
      expect(new URL(frame.src).searchParams.get("binding")).toBe("tok-123");
      firstSrc = frame.src;
    });

    await sessions.restart(created.id);

    await waitFor(() => {
      const frame = screen.getByTitle("Silent guest app") as HTMLIFrameElement;
      expect(frame.src).toMatch(MODULE_APP_ORIGIN);
      expect(frame.src).not.toBe(firstSrc);
    });

    fireEvent.click(screen.getByRole("link", { name: "Manage module" }));

    await waitFor(() => {
      expect(currentPath).toBe(`/modules/${encodeURIComponent(created.id)}`);
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();

    await sessions.shutdown();
  });
});
