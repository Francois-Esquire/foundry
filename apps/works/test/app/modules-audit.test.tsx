import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutionAudit } from "~/main/execution/audit";
import { createModuleLibrary } from "~/main/modules/library";
import type { AuditRun } from "~/shared/audit";
import { WORKS_TASKS } from "~/shared/execution";
import { OBSERVATION } from "~/shared/observations";
import { fakeApi, openFakeVault } from "../helpers/fake-api";
import { renderApp } from "../helpers/render-app";
import { unrecordedSaves } from "../helpers/source-saves";

const active = vi.hoisted(() => ({
  api: undefined as ReturnType<typeof fakeApi> | undefined,
}));
vi.mock("~/app/api/client", () => ({ worksApi: () => active.api }));

afterEach(cleanup);

describe("ModulesPage and Audit UI", () => {
  it("navigates across Catalog, Dashboard, Execution Runs (with pool), and Artifact Saves using TabBar", async () => {
    const library = createModuleLibrary(new MemoryArtifactStore(), {
      saves: unrecordedSaves,
    });
    const module = await library.create("Audited app");

    const run: AuditRun = {
      correlation: { moduleId: module.id },
      id: "rn-audit-1",
      jobId: "job-1",
      kind: "task",
      name: WORKS_TASKS.save,
      observations: [
        {
          data: {
            actor: "user",
            artifactId: module.artifactId,
            contentId: "cnt-1",
            kind: "source",
            moduleId: module.id,
            updatedAt: "2026-05-01T12:00:00.000Z",
          },
          id: "obs-1",
          kind: "result",
          startedAt: "2026-05-01T12:00:00.000Z",
          status: "complete",
          type: OBSERVATION.save,
        },
      ],
      pool: `module/${module.id}/workflows`,
      revision: 2,
      sequence: 1,
      status: "complete",
      timestamps: {
        queuedAt: "2026-05-01T11:59:59.000Z",
        settledAt: "2026-05-01T12:00:00.000Z",
        startedAt: "2026-05-01T11:59:59.500Z",
        updatedAt: "2026-05-01T12:00:00.000Z",
      },
    };
    const audit = new ExecutionAudit({
      runs: {
        gaps: () => [],
        subscribe: async () => ({
          snapshot: [run] as never,
          unsubscribe: () => undefined,
        }),
      },
    });

    active.api = fakeApi(await openFakeVault(), library, { audit });

    renderApp("/modules");
    expect(await screen.findByText("Audited app")).toBeDefined();

    // Switch to Dashboard tab.
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Dashboard" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(await screen.findByText("Source save")).toBeDefined();

    // Switch to Execution Runs tab -> verify pool column displays module FIFO pool name.
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Execution Runs" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(
      await screen.findByText(`module/${module.id}/workflows`)
    ).toBeDefined();

    // Switch to Artifact Saves tab -> verify committed source save row renders.
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Artifact Saves" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(await screen.findByText("Source")).toBeDefined();
    expect(screen.getByText("You")).toBeDefined();
  });
});
