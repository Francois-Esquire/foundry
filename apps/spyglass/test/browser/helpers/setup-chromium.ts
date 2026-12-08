import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

export default function setup(): void {
  if (process.env.CI && !existsSync(chromium.executablePath())) {
    execFileSync("bun", ["run", "prepare:chromium"], {
      cwd: resolve(import.meta.dirname, "../../.."),
      stdio: "inherit",
    });
  }
}
