import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ModuleAccessPanel } from "~/app/modules/module-access";
import {
  defineUnary,
  fields,
  noConstraints,
  object,
  text,
} from "~/main/gateway/provider-kit";
import { fakeApi, openFakeVault } from "../helpers/fake-api";
import { inlineExecution } from "../helpers/inline-execution";
import { installedProcess } from "../helpers/installed-programs";

const LIFT_RESTRICTION = /Lift restriction/;
const REVOKE_WEATHER = /Revoke works\.test\.weather/;

const active = vi.hoisted(() => ({
  api: undefined as ReturnType<typeof fakeApi> | undefined,
}));
vi.mock("~/app/api/client", () => ({ worksApi: () => active.api }));

afterEach(() => {
  cleanup();
});

async function tempDir(prefix: string) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() =>
    rm(directory, { force: true, maxRetries: 5, recursive: true })
  );
  return directory;
}

describe("ModuleAccessPanel", () => {
  it("approves, revokes, restricts, and lifts restrictions through unified @foundry/authorization", async () => {
    const root = await tempDir("works-access-ui-");
    const weather = defineUnary({
      capability: "works.test.weather",
      documentation: "Reads local forecast.",
      input: fields({}),
      async invoke() {
        return { summary: "sunny" };
      },
      output: object({ summary: text("Summary") }, ["summary"]),
      policy: noConstraints(
        "works.test.weather",
        "own",
        "works.test.weather takes no constraints"
      ),
    });

    const host = installedProcess(
      new MemoryArtifactStore(),
      inlineExecution,
      root,
      [weather]
    );
    const created = await host.library.create("Access UI test");
    await host.release(created.id, "0.1.0", {
      capabilities: [
        {
          alias: "weather",
          capability: "works.test.weather",
          reason: "Show forecast",
          required: true,
          version: 1,
        },
      ],
    });

    active.api = fakeApi(await openFakeVault(), host.library, {
      access: host.access,
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <ModuleAccessPanel moduleId={created.id} />
      </QueryClientProvider>
    );

    // Initially pending approval.
    expect(await screen.findByText("Needs approval to start")).toBeDefined();

    // Approve grant.
    fireEvent.click(screen.getByRole("button", { name: "Approve weather" }));
    expect(await screen.findByText("Approved")).toBeDefined();

    // Add a deny restriction -> blocks the capability.
    fireEvent.change(screen.getByLabelText("Restriction capability"), {
      target: { value: "works.test.weather" },
    });
    fireEvent.change(screen.getByLabelText("Restriction reason"), {
      target: { value: "Paused by operator" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add restriction" }));
    expect(await screen.findByText("Deny: Paused by operator")).toBeDefined();

    // Lift restriction -> capability returns to Approved.
    fireEvent.click(screen.getByRole("button", { name: LIFT_RESTRICTION }));
    await waitFor(() => {
      expect(screen.queryByText("Deny: Paused by operator")).toBeNull();
    });
    expect(await screen.findByText("Approved")).toBeDefined();

    // Revoke grant -> returns to Needs approval to start.
    fireEvent.click(screen.getByRole("button", { name: REVOKE_WEATHER }));
    expect(await screen.findByText("Needs approval to start")).toBeDefined();
  });
});
