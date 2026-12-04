import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, onTestFinished } from "vitest";
import { router } from "~/main/api";
import type { DesktopBridge } from "~/main/desktop/bridge";
import { moduleFolder } from "~/main/modules/local-library";
import type { ThemeFeed } from "~/main/modules/theme-capability";
import { composeWorks } from "~/main/works";
import { openFakeVault } from "../helpers/fake-api";
import { COMPOSED_WORKS_TIMEOUT_MS, composeTestWorks } from "../helpers/works";

const ELECTRON_IMPORT = /from\s+["']electron["']/;
const ELECTRON_REQUIRE = /require\(["']electron["']\)/;

async function tempDir(prefix: string) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() =>
    rm(directory, { force: true, maxRetries: 5, recursive: true })
  );
  return directory;
}

describe("Headless control plane (composeWorks)", () => {
  it("contains zero direct electron imports in src/main/works.ts", async () => {
    const source = await readFile(
      path.resolve(import.meta.dirname, "../../src/main/works.ts"),
      "utf8"
    );
    expect(source).not.toMatch(ELECTRON_IMPORT);
    expect(source).not.toMatch(ELECTRON_REQUIRE);
  });

  it(
    "composes the full control plane headlessly and wires optional ThemeFeed cleanly",
    async () => {
      const directory = await tempDir("works-compose-");
      const vault = await openFakeVault();
      const { works } = await composeTestWorks(directory);
      try {
        const client = createRouterClient(router, {
          context: { ...works.rpc, vault },
        });
        const created = await client.modules.create({ name: "Headless app" });
        expect(created.name).toBe("Headless app");

        const details = await client.modules.details({ id: created.id });
        expect(details?.source["packages/app/src/App.tsx"]).toContain(
          "Headless app"
        );
        expect(
          details?.source["packages/module-sdk/src/gateway.ts"] ?? ""
        ).not.toContain("works.system.theme");

        const power = await client.power.get({ id: created.id });
        expect(power.on).toBe(true);
        const turnedOff = await client.power.set({ id: created.id, on: false });
        expect(turnedOff.on).toBe(false);

        const settings = await client.moduleSettings.get({ id: created.id });
        expect(settings.moduleId).toBe(created.id);
      } finally {
        await works.close();
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );

  it(
    "advertises works.system.theme when an optional ThemeFeed is injected",
    async () => {
      const directory = await tempDir("works-theme-feed-");
      const vault = await openFakeVault();
      const theme: ThemeFeed = {
        async *watch() {
          yield { effective: "dark", mode: "dark", revision: 1 };
        },
      };
      const desktop: DesktopBridge = {
        available: () => true,
        theme,
      };
      const { works } = await composeTestWorks(directory, { desktop });
      try {
        const client = createRouterClient(router, {
          context: { ...works.rpc, vault },
        });
        const created = await client.modules.create({ name: "Themed app" });
        const details = await client.modules.details({ id: created.id });
        const hasThemeCapability = Object.values(details?.source ?? {}).some(
          (content) => content.includes("works.system.theme")
        );
        expect(hasThemeCapability).toBe(true);
      } finally {
        await works.close();
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );

  it("cleans up resources if a later startup step fails", async () => {
    const directory = await tempDir("works-fail-start-");
    await expect(
      composeWorks({
        moduleRoot: path.join(directory, "modules"),
        print: () => undefined,
        programs: () => Promise.reject(new Error("runtime boot failed")),
        userData: directory,
      })
    ).rejects.toThrow("runtime boot failed");
  });

  it(
    "reopens cleanly and captures offline disk source edits without crashing startup",
    async () => {
      const directory = await tempDir("works-offline-edit-");
      const moduleRoot = path.join(directory, "modules");
      let moduleId: string;
      {
        const { works } = await composeTestWorks(directory);
        try {
          const created = await works.rpc.modules.create("Offline edited app");
          moduleId = created.id;
        } finally {
          await works.close();
        }
      }

      const appFile = path.join(
        moduleFolder(moduleRoot, moduleId).source,
        "packages/app/src/App.tsx"
      );
      await writeFile(appFile, "export const editedOffline = true;\n", "utf8");

      {
        const { works } = await composeTestWorks(directory);
        try {
          const details = await works.rpc.modules.details(moduleId);
          expect(details?.source["packages/app/src/App.tsx"]).toBe(
            "export const editedOffline = true;\n"
          );
        } finally {
          await works.close();
        }
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );
});
