import type { Browser } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FakeRepository } from "../scan/helpers/github-fake";
import { fakeGitHub } from "../scan/helpers/github-fake";
import { routeGitHub } from "./helpers/github-route";
import {
  expectOnlyOfficialOrigins,
  isEngine,
  launchChromium,
  openScanPage,
  resultPanel,
  SCAN_PATH,
  type ScanPage,
  scan,
  serveScanSite,
  statuses,
} from "./helpers/scan-page";

const COMMIT = "1111111111111111111111111111111111111111";
const COUNT = /\d+ of \d+/;
const ANALYSIS_STEP =
  /Loading the analysis engine|Discovering|Preparing|Analysing|Deriving|Assembling/;

const workspace = (name: string): FakeRepository => ({
  commits: {
    [COMMIT]: {
      "package.json": JSON.stringify({
        name,
        private: true,
        workspaces: ["packages/*"],
      }),
      "packages/core/package.json": JSON.stringify({
        exports: "./src/index.ts",
        name: `@${name}/core`,
      }),
      "packages/core/src/index.ts":
        'export { total } from "./sum";\nexport const label = "core";\n',
      "packages/core/src/sum.ts":
        "export const total = (values: number[]) => values.reduce((a, b) => a + b, 0);\n",
      "packages/web/package.json": JSON.stringify({
        dependencies: { [`@${name}/core`]: "workspace:*" },
        name: `@${name}/web`,
      }),
      "packages/web/src/index.ts": `import { label, total } from "@${name}/core";\nexport const view = () => \`\${label}: \${total([1, 2])}\`;\n`,
      "README.md": "# fixture\n",
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
    },
  },
  defaultBranch: "main",
  refs: { main: COMMIT },
});

let browser: Browser;
let site: ReturnType<typeof serveScanSite>;
const opened: ScanPage[] = [];

beforeAll(async () => {
  site = serveScanSite();
  browser = await launchChromium();
});

afterEach(async () => {
  await Promise.all(opened.splice(0).map(({ context }) => context.close()));
});

afterAll(async () => {
  await browser?.close();
  site?.stop();
});

async function open(
  repositories: Record<string, FakeRepository> = {
    "octo/demo": workspace("demo"),
  },
  query = ""
) {
  const github = fakeGitHub(repositories);
  const scanPage = await openScanPage(browser, site.origin, query);
  opened.push(scanPage);
  await routeGitHub(scanPage.page, github);
  return { github, ...scanPage };
}

const githubRequests = (requests: readonly string[]) =>
  requests.filter((url) => !url.startsWith("http://127.0.0.1"));

describe("scan page (mocked GitHub, real Chromium, WASM Web Worker)", () => {
  it("serves noindex route without eager engine load, downloads, analyses in a Web Worker, and opens the viewer", async () => {
    const { errors, page, requests } = await open();

    await page.goto(`${site.origin}/`);
    expect(await page.locator(`a[href="${SCAN_PATH}"]`).count()).toBe(0);
    const sitemap = await page.request.get(`${site.origin}/sitemap.xml`);
    expect(await sitemap.text()).not.toContain(SCAN_PATH);
    expect(requests.some(isEngine)).toBe(false);
    expect(githubRequests(requests)).toEqual([]);

    const loaded = requests.length;
    await page.goto(`${site.origin}${SCAN_PATH}`);
    expect(
      await page.locator('meta[name="robots"]').getAttribute("content")
    ).toBe("noindex");
    expect(await page.title()).toBe("Spyglass: scan a repository");
    await page.getByLabel("Public GitHub repository").waitFor();

    const own = requests.slice(loaded);
    expect(own.length).toBeGreaterThan(0);
    expectOnlyOfficialOrigins(own, site.origin);
    expect(own).toContain(`${site.origin}/favicon.svg`);
    expect(requests.some(isEngine)).toBe(false);
    expect(githubRequests(requests)).toEqual([]);

    await scan(page, { repo: "https://github.com/octo/demo" });
    await expect
      .poll(() => resultPanel(page).isVisible(), { timeout: 60_000 })
      .toBe(true);
    const panel = resultPanel(page);
    expect(await panel.textContent()).toContain(
      `octo/demo @ ${COMMIT.slice(0, 7)}`
    );
    await panel.getByText("What this scan could and could not see").click();
    const details = await panel.textContent();
    expect(details).toContain(COMMIT);
    expect(details).toContain("default branch (main)");
    expect(details).toContain("History unavailable");
    expect(details).toContain("1 files not selected for analysis");

    await expect.poll(() => page.locator("canvas").count()).toBeGreaterThan(0);
    await page.getByRole("button", { exact: true, name: "Legend" }).click();
    await expect.poll(() => page.getByRole("dialog").isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await expect.poll(() => page.getByRole("dialog").isVisible()).toBe(false);
    expect(
      await statuses(page).then((lines) =>
        lines.map((line) => line.replace(COUNT, "N of M"))
      )
    ).toEqual(
      expect.arrayContaining([
        "Resolving the commit on GitHub…",
        "Listing the repository's files…",
        "Downloading files from GitHub: N of M",
        "Preparing the TypeScript program and module graph…",
      ])
    );
    const scanRequests = requests.slice(loaded);
    expectOnlyOfficialOrigins(scanRequests, site.origin);

    const [engine, ...again] = scanRequests.filter(isEngine);
    expect(engine).toBeDefined();
    expect(again).toEqual([]);
    expect(new URL(engine ?? "").origin).toBe(site.origin);
    const served = await page.request.get(engine ?? "");
    expect(served.status()).toBe(200);
    expect(served.headers()["content-type"]).toContain("wasm");

    const api = scanRequests.filter((url) =>
      url.startsWith("https://api.github.com/")
    );
    expect(api).toHaveLength(3);
    const raw = scanRequests.filter((url) =>
      url.startsWith("https://raw.githubusercontent.com/")
    );
    expect(raw.length).toBeGreaterThan(0);
    expect(raw.every((url) => url.includes(`/octo/demo/${COMMIT}/`))).toBe(
      true
    );
    expect(errors).toEqual([]);
  });

  it("cancels during analysis, terminating the worker cleanly", async () => {
    const { page } = await open();

    await page.evaluate(() => {
      const observer = new MutationObserver(() => {
        const line =
          document.querySelector(".spyglass-scan-status p")?.textContent ?? "";
        const steps = [
          "Loading the analysis engine",
          "Discovering",
          "Preparing",
          "Analysing",
          "Deriving",
          "Assembling",
        ];
        if (steps.some((step) => line.includes(step))) {
          observer.disconnect();
          (window as unknown as { __cancelledAt: string }).__cancelledAt = line;
          for (const button of document.querySelectorAll("button")) {
            if (button.textContent === "Cancel") {
              button.click();
            }
          }
        }
      });
      observer.observe(document.body, {
        characterData: true,
        childList: true,
        subtree: true,
      });
    });
    await scan(page, { repo: "https://github.com/octo/demo" });
    await expect
      .poll(() => page.getByRole("status").textContent(), { timeout: 60_000 })
      .toContain("Scan cancelled. Nothing was kept.");
    expect(
      await page.evaluate(
        () => (window as unknown as { __cancelledAt: string }).__cancelledAt
      )
    ).toMatch(ANALYSIS_STEP);
    await page.waitForTimeout(1500);
    expect(await resultPanel(page).count()).toBe(0);
  });
});
