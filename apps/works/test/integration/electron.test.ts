import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  runElectronProgram,
  temporaryProfile,
} from "../helpers/electron-programs";

describe("Electron programs", () => {
  it("streams vault status to the renderer", async () => {
    const userData = await temporaryProfile();

    expect(
      await runElectronProgram("vault-stream.smoke.cjs", [
        path.join(userData, "stream-profile"),
      ])
    ).toBe(0);
  }, 70_000);

  it("reopens a created module after a restart", async () => {
    const userData = await temporaryProfile();

    expect(
      await runElectronProgram("module-library.smoke.cjs", ["create", userData])
    ).toBe(0);
    expect(
      await runElectronProgram("module-library.smoke.cjs", ["reopen", userData])
    ).toBe(0);
  }, 130_000);

  it("previews a module from a local HTTP fixture", async () => {
    const userData = await temporaryProfile();

    expect(
      await runElectronProgram("module-preview.smoke.cjs", [
        path.join(userData, "preview-profile"),
      ])
    ).toBe(0);
  }, 70_000);

  it.runIf(process.env.WORKS_ELECTRON_BUILD === "1")(
    "builds a created module in Microsandbox",
    async () => {
      const userData = await temporaryProfile();

      expect(
        await runElectronProgram(
          "module-build.smoke.cjs",
          [path.join(userData, "build-profile")],
          720_000
        )
      ).toBe(0);
    },
    730_000
  );

  it.runIf(process.env.WORKS_ELECTRON_RUNTIME === "1")(
    "previews a module running in Microsandbox",
    async () => {
      const userData = await temporaryProfile();

      expect(
        await runElectronProgram(
          "module-preview.smoke.cjs",
          [path.join(userData, "runtime-profile"), "runtime"],
          240_000
        )
      ).toBe(0);
    },
    250_000
  );
});
