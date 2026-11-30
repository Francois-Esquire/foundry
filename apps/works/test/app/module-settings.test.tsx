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
import { ModuleSettingsPanel } from "~/app/modules/module-settings";
import { createModuleLibrary } from "~/main/modules/library";
import { ModuleSettings } from "~/main/modules/settings";
import { fakeApi, openFakeVault } from "../helpers/fake-api";
import { inlineExecution } from "../helpers/inline-execution";
import { unrecordedSaves } from "../helpers/source-saves";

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

function renderSettings(moduleId: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ModuleSettingsPanel moduleId={moduleId} />
    </QueryClientProvider>
  );
}

describe("ModuleSettingsPanel", () => {
  it("disables inputs while saving and preserves user edits cleanly (PR #8 guard)", async () => {
    const directory = await tempDir("works-settings-ui-");
    const library = createModuleLibrary(new MemoryArtifactStore(), {
      saves: unrecordedSaves,
    });
    const module = await library.create("Settings app");
    const gate = Promise.withResolvers<void>();
    let firstSave = true;

    const realSettings = new ModuleSettings({
      directory,
      execution: inlineExecution,
      library,
    });
    const deferredSettings = {
      get: (id: string) => realSettings.get(id),
      async set(id: string, values: Parameters<ModuleSettings["set"]>[1]) {
        if (firstSave) {
          firstSave = false;
          await gate.promise;
        }
        return realSettings.set(id, values);
      },
      user: (id: string) => realSettings.user(id),
    };

    active.api = fakeApi(await openFakeVault(), library, {
      moduleSettings: deferredSettings as unknown as ModuleSettings,
    });

    renderSettings(module.id);
    const cpuInput = (await screen.findByLabelText(
      "resources.cpus"
    )) as HTMLInputElement;
    const memInput = screen.getByLabelText(
      "resources.memoryBytes"
    ) as HTMLInputElement;

    fireEvent.change(cpuInput, { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));

    // While save is in-flight, inputs MUST be disabled so newer edits cannot be silently clobbered.
    await waitFor(() => {
      expect(cpuInput.disabled).toBe(true);
      expect(memInput.disabled).toBe(true);
    });

    // Release the in-flight save and verify persisted state and re-enabled inputs.
    gate.resolve();
    await waitFor(() => {
      expect(cpuInput.disabled).toBe(false);
    });
    expect(cpuInput.value).toBe("2");
    expect((await realSettings.user(module.id))["resources.cpus"]).toBe(2);
  });

  it("saves valid overrides and lets the user reset back to defaults", async () => {
    const directory = await tempDir("works-settings-reset-");
    const library = createModuleLibrary(new MemoryArtifactStore(), {
      saves: unrecordedSaves,
    });
    const module = await library.create("Resettable settings");
    const moduleSettings = new ModuleSettings({
      directory,
      execution: inlineExecution,
      library,
    });
    active.api = fakeApi(await openFakeVault(), library, { moduleSettings });

    renderSettings(module.id);
    const cpuInput = (await screen.findByLabelText(
      "resources.cpus"
    )) as HTMLInputElement;

    fireEvent.change(cpuInput, { target: { value: "1.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(async () => {
      expect((await moduleSettings.user(module.id))["resources.cpus"]).toBe(
        1.5
      );
    });

    // Clearing the field and saving resets the override back to host default.
    fireEvent.change(cpuInput, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(async () => {
      expect(
        (await moduleSettings.user(module.id))["resources.cpus"]
      ).toBeUndefined();
    });
    expect(cpuInput.value).toBe("");
  });
});
