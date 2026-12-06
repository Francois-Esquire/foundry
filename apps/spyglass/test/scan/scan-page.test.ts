// @vitest-environment happy-dom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BrowserScanner,
  createBrowserScanner,
} from "../../src/web/scan/scan-client";
import { ScanPage } from "../../src/web/scan/scan-page";
import { createInProcessScanWorker } from "../helpers/in-process-scan-worker";
import { setupViewerDom } from "../helpers/viewer-dom";
import {
  deferred,
  type FakeRepository,
  fakeGitHub,
} from "./helpers/github-fake";

const fake = await vi.hoisted(async () =>
  (await import("../helpers/fake-islands")).createFakeIslandsFactory()
);

vi.mock("../../src/web/islands/gpu/islands/api/islands", () => ({
  createIslands: vi.fn(() => fake.create()),
  DEFAULT_ISLANDS_SETTINGS: { selection: false, waveAmplitude: 1 },
}));

const COMMIT = "1111111111111111111111111111111111111111";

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

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  fake.reset();
  window.history.replaceState(null, "", "/spyglass/scan/");
  ({ container, root } = setupViewerDom());
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
});

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function inputByName(name: "dir" | "ref" | "repo"): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(
    `input[name="${name}"]`
  );
  if (!input) {
    throw new Error(`Missing input[name="${name}"]`);
  }
  return input;
}

function buttonByText(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === label
  );
  if (!found) {
    throw new Error(`Missing button "${label}"`);
  }
  return found;
}

const alertText = () =>
  container.querySelector('[role="alert"]')?.textContent ?? "";

const statusText = () =>
  container.querySelector('[role="status"]')?.textContent ?? "";

const resultPanel = () =>
  container.querySelector('aside[aria-label="Browser scan"]');

async function submitScan(fields: {
  dir?: string;
  ref?: string;
  repo: string;
}): Promise<void> {
  await act(async () => {
    setInputValue(inputByName("repo"), fields.repo);
    setInputValue(inputByName("ref"), fields.ref ?? "");
    setInputValue(inputByName("dir"), fields.dir ?? "");
  });
  await act(async () => {
    const form = container.querySelector("form");
    if (!form) {
      throw new Error("Missing scan form");
    }
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true })
    );
  });
}

async function clickButton(label: string): Promise<void> {
  await act(async () => {
    buttonByText(label).click();
  });
}

function waitForAssertion(check: () => void, timeout = 15_000): Promise<void> {
  return vi.waitFor(
    async () => {
      await act(async () => {
        await Promise.resolve();
      });
      check();
    },
    { interval: 10, timeout }
  );
}

async function mountScanPage(
  repositories: Record<string, FakeRepository> = {
    "octo/demo": workspace("demo"),
    "octo/other": workspace("other"),
  },
  options: { fetchOverride?: typeof fetch; query?: string } = {}
) {
  if (options.query) {
    window.history.replaceState(null, "", `/spyglass/scan/${options.query}`);
  }
  const github = fakeGitHub(repositories);
  const spawnWorker = vi.fn(() => createInProcessScanWorker());
  const baseScanner = createBrowserScanner({
    fetch: options.fetchOverride ?? github.fetch,
    spawnWorker,
  });
  const scans: Promise<void>[] = [];
  const scanner: BrowserScanner = {
    reset: () => baseScanner.reset(),
    scanGitHubRepository: (input, scanOptions) => {
      const run = baseScanner.scanGitHubRepository(input, scanOptions);
      scans.push(
        run.then(
          () => undefined,
          () => undefined
        )
      );
      return run;
    },
  };
  await act(async () => {
    root.render(createElement(ScanPage, { scanner }));
  });
  return { github, scanner, scans, spawnWorker };
}

describe("ScanPage state machine (happy-dom + real WASM engine)", () => {
  it("refuses an unsupported URL at once, loading nothing", async () => {
    const { github, spawnWorker } = await mountScanPage();
    await submitScan({ repo: "https://gitlab.com/octo/demo" });
    expect(alertText()).toContain(
      "only public repositories on github.com are supported"
    );
    expect(github.urls()).toEqual([]);
    expect(spawnWorker).not.toHaveBeenCalled();
  });

  it("names a ref that does not exist", async () => {
    await mountScanPage();
    await submitScan({
      ref: "no-such-branch",
      repo: "https://github.com/octo/demo",
    });
    await waitForAssertion(() => {
      expect(alertText()).toContain(
        'No commit was found for ref "no-such-branch" of github.com/octo/demo.'
      );
    });
    expect(alertText()).toContain("Ref not found");
  });

  it("names a missing repository without claiming it is private", async () => {
    await mountScanPage();
    await submitScan({ repo: "https://github.com/octo/missing" });
    await waitForAssertion(() => {
      expect(alertText()).toContain(
        "Without credentials GitHub answers the same for a private repository"
      );
    });
  });

  it("reports GitHub's rate limit with its reset, and a retry succeeds once it lifts", async () => {
    const { github } = await mountScanPage();
    const limit = new Set(["rate"]);
    github.hook(() =>
      limit.has("rate")
        ? new Response("{}", {
            headers: {
              "content-type": "application/json",
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": "1794203326",
            },
            status: 403,
          })
        : undefined
    );
    await submitScan({ repo: "https://github.com/octo/demo" });
    await waitForAssertion(() => {
      expect(alertText()).toContain("GitHub's rate limit was reached");
    });
    expect(alertText()).toContain("it resets at 2026-11-09T05:48:46.000Z");

    limit.delete("rate");
    await clickButton("Try again");
    await waitForAssertion(() => {
      expect(resultPanel()?.textContent).toContain("octo/demo");
    });
  });

  it("reports a blocked or failed network request without falling back", async () => {
    const blockedFetch = vi.fn(() =>
      Promise.reject(new TypeError("Failed to fetch"))
    ) as unknown as typeof fetch;
    await mountScanPage(undefined, { fetchOverride: blockedFetch });
    await submitScan({ repo: "https://github.com/octo/demo" });
    await waitForAssertion(() => {
      expect(alertText()).toContain("or the response was blocked cross-origin");
    });
  });

  it("refuses a repository over the 5000-file limit before downloading any file", async () => {
    const files: Record<string, string> = { "package.json": "{}" };
    for (let index = 0; index < 5001; index += 1) {
      files[`src/m${index}.ts`] = `export const v${index} = ${index};\n`;
    }
    const { github } = await mountScanPage({
      "octo/huge": {
        commits: { [COMMIT]: files },
        defaultBranch: "main",
        refs: { main: COMMIT },
      },
    });
    await submitScan({ repo: "https://github.com/octo/huge" });
    await waitForAssertion(() => {
      expect(alertText()).toContain("over the provisional 5000-file limit");
    });
    expect(
      github
        .urls()
        .some((url) => url.startsWith("https://raw.githubusercontent.com/"))
    ).toBe(false);
  });

  it("cancels during download; late responses publish and report nothing", async () => {
    const { github, scans } = await mountScanPage();
    const held = deferred<void>();
    const settled = deferred<void>();
    github.hook(async (url) => {
      if (url.host === "raw.githubusercontent.com") {
        try {
          await held.promise;
        } finally {
          settled.resolve();
        }
      }
    });
    await submitScan({ repo: "https://github.com/octo/demo" });
    await waitForAssertion(() => {
      expect(statusText()).toContain("Downloading files from GitHub");
    });
    await clickButton("Cancel");
    expect(statusText()).toContain("Scan cancelled. Nothing was kept.");
    const before = statusText();
    held.resolve();
    await settled.promise;
    await act(async () => {
      await Promise.all(scans);
    });
    expect(statusText()).toBe(before);
    expect(resultPanel()).toBeNull();
  });

  for (const refused of [
    "https://gitlab.com/octo/demo",
    "https://example.com/repository",
  ]) {
    it(`a refused URL (${refused}) submitted mid-scan replaces nothing; the scan finishes`, async () => {
      const { github } = await mountScanPage();
      const held = deferred<void>();
      github.hook(async (url) => {
        if (url.host === "raw.githubusercontent.com") {
          await held.promise;
        }
      });
      await submitScan({ repo: "https://github.com/octo/demo" });
      await waitForAssertion(() => {
        expect(statusText()).toContain("Downloading files from GitHub");
      });
      await submitScan({ repo: refused });
      expect(alertText()).toContain("That repository URL is not supported");
      expect(statusText()).toContain("Downloading files from GitHub");
      expect(buttonByText("Cancel")).toBeDefined();

      held.resolve();
      await waitForAssertion(() => {
        expect(resultPanel()?.textContent).toContain("octo/demo");
      });
      expect(container.querySelector('[role="alert"]')).toBeNull();
      await clickButton("New scan");
      expect(container.querySelector('[role="alert"]')).toBeNull();
    });
  }

  it("a second scan replaces a running one, which never shows or publishes", async () => {
    const { github, scans } = await mountScanPage();
    const held = deferred<void>();
    const settled = deferred<void>();
    github.hook(async (url) => {
      if (
        url.host === "raw.githubusercontent.com" &&
        url.pathname.startsWith("/octo/demo/")
      ) {
        try {
          await held.promise;
        } finally {
          settled.resolve();
        }
      }
    });
    await submitScan({ repo: "https://github.com/octo/demo" });
    await waitForAssertion(() => {
      expect(statusText()).toContain("Downloading files from GitHub");
    });
    await submitScan({ repo: "https://github.com/octo/other" });
    await waitForAssertion(() => {
      expect(resultPanel()?.textContent).toContain("octo/other");
    });
    held.resolve();
    await settled.promise;
    await act(async () => {
      await Promise.all(scans);
    });
    expect(resultPanel()?.textContent).toContain("octo/other");
    expect(resultPanel()?.textContent).not.toContain("octo/demo");
  });

  it("starts over, and a reload prefills the form without scanning", async () => {
    const { github } = await mountScanPage();
    await submitScan({ ref: "nope", repo: "https://github.com/octo/demo" });
    await waitForAssertion(() => {
      expect(alertText()).toContain("Ref not found");
    });
    expect(new URLSearchParams(window.location.search).get("ref")).toBe("nope");

    const savedSearch = window.location.search;
    await act(() => root.unmount());
    container.remove();
    ({ container, root } = setupViewerDom());
    const { github: reloadedGithub } = await mountScanPage(undefined, {
      query: savedSearch,
    });
    expect(inputByName("repo").value).toBe("https://github.com/octo/demo");
    expect(inputByName("ref").value).toBe("nope");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(reloadedGithub.urls()).toEqual([]);

    await clickButton("Scan");
    await waitForAssertion(() => {
      expect(alertText()).toContain("Ref not found");
    });
    await clickButton("Start over");
    expect(inputByName("repo").value).toBe("");
    expect(window.location.search).toBe("");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(github.urls().length).toBeGreaterThan(0);
  });

  it("keeps the map when a new scan is begun and then abandoned", async () => {
    await mountScanPage();
    await submitScan({ repo: "https://github.com/octo/demo" });
    await waitForAssertion(() => {
      expect(resultPanel()?.textContent).toContain("octo/demo");
    });

    await clickButton("New scan");
    await clickButton("Keep this map");
    expect(resultPanel()?.textContent).toContain("octo/demo");

    await clickButton("New scan");
    await submitScan({ repo: "https://github.com/octo" });
    expect(alertText()).toContain("That repository URL is not supported");
    expect(container.querySelectorAll("canvas").length).toBeGreaterThan(0);

    await submitScan({ ref: "main", repo: "https://github.com/octo/other" });
    await waitForAssertion(() => {
      expect(resultPanel()?.textContent).toContain("octo/other");
    });
  });
});
