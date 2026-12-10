import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { composeModuleStarter } from "@foundry/module-template";
import { buildModuleSdkPack } from "@foundry/modules/sdk";
import { describe, expect, it } from "vitest";

const execute = promisify(execFile);

interface ServeSecurityReport {
  readonly devProxy: {
    readonly doubleSlash: {
      readonly pathname: string;
      readonly search: string;
      readonly status: number;
    };
    readonly fetchedUrls: readonly string[];
    readonly normalAsset: {
      readonly pathname: string;
      readonly status: number;
    };
    readonly origin: string;
    readonly tripleSlash: {
      readonly pathname: string;
      readonly status: number;
    };
    readonly unavailableStatus: number;
  };
  readonly staticFiles: {
    readonly assetBody: string;
    readonly assetStatus: number;
    readonly malformedStatus: number;
    readonly missingAssetStatus: number;
    readonly rootBody: string;
    readonly rootStatus: number;
    readonly spaFallbackBody: string;
    readonly spaFallbackStatus: number;
    readonly traversals: readonly {
      readonly body: string;
      readonly path: string;
      readonly status: number;
    }[];
  };
}

describe("starter server serveApplication security guards", () => {
  it("keeps dev proxy requests strictly on the Vite origin and blocks static path traversal", async () => {
    const files = await composeModuleStarter({
      id: "security-check",
      name: "Security Check",
      sdk: await buildModuleSdkPack(),
    });
    const serveApplicationSource =
      files["packages/server/src/serve-application.ts"];
    if (!serveApplicationSource) {
      throw new Error(
        "Starter workspace is missing packages/server/src/serve-application.ts"
      );
    }

    const root = await mkdtemp(
      path.join(tmpdir(), "foundry-module-serve-security-")
    );
    try {
      const appRoot = path.join(root, "app");
      const siblingRoot = path.join(root, "app-secret");
      await mkdir(path.join(appRoot, "assets"), { recursive: true });
      await mkdir(siblingRoot, { recursive: true });

      await writeFile(
        path.join(root, "serve-application.ts"),
        serveApplicationSource,
        "utf8"
      );
      await writeFile(
        path.join(appRoot, "index.html"),
        '<div id="root">app</div>',
        "utf8"
      );
      await writeFile(
        path.join(appRoot, "assets", "main.js"),
        "export const ok = true;\n",
        "utf8"
      );
      await writeFile(path.join(root, "secret.txt"), "TOP_SECRET", "utf8");
      await writeFile(
        path.join(siblingRoot, "secret.txt"),
        "SIBLING_SECRET",
        "utf8"
      );

      const runner = path.join(root, "run.ts");
      await writeFile(
        runner,
        `import { serveApplication } from "./serve-application.ts";

const appRoot = process.argv[2];
const vite = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const url = new URL(request.url);
    return Response.json({ pathname: url.pathname, search: url.search });
  },
});
const origin = \`http://127.0.0.1:\${vite.port}\`;
const fetchedUrls: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const targetUrl = input instanceof URL
    ? input
    : new URL(typeof input === "string" ? input : input.url);
  fetchedUrls.push(targetUrl.href);
  if (targetUrl.origin !== origin) {
    throw new Error(\`SSRF guard bypassed: attempted fetch to \${targetUrl.href}\`);
  }
  return realFetch(input, init);
}) as typeof fetch;

const doubleSlashRes = await serveApplication(
  new Request("http://127.0.0.1:3000//evil.host/steal?token=1"),
  { appRoot, developmentAppOrigin: origin },
);
const doubleSlashBody = await doubleSlashRes.json() as { pathname: string; search: string };

const tripleSlashRes = await serveApplication(
  new Request("http://127.0.0.1:3000///evil.host/steal"),
  { appRoot, developmentAppOrigin: origin },
);
const tripleSlashBody = await tripleSlashRes.json() as { pathname: string };

const normalAssetRes = await serveApplication(
  new Request("http://127.0.0.1:3000/assets/main.js"),
  { appRoot, developmentAppOrigin: origin },
);
const normalAssetBody = await normalAssetRes.json() as { pathname: string };

await vite.stop(true);
const unavailableRes = await serveApplication(
  new Request("http://127.0.0.1:3000/"),
  { appRoot, developmentAppOrigin: origin },
);

const rootRes = await serveApplication(
  new Request("http://127.0.0.1:3000/"),
  { appRoot },
);
const assetRes = await serveApplication(
  new Request("http://127.0.0.1:3000/assets/main.js"),
  { appRoot },
);
const spaFallbackRes = await serveApplication(
  new Request("http://127.0.0.1:3000/settings/profile"),
  { appRoot },
);
const missingAssetRes = await serveApplication(
  new Request("http://127.0.0.1:3000/assets/missing.js"),
  { appRoot },
);
const malformedRes = await serveApplication(
  new Request("http://127.0.0.1:3000/%E0%A4%A"),
  { appRoot },
);

const traversalPaths = [
  "/..%2fsecret.txt",
  "/..%2Fsecret.txt",
  "/%2e%2e%2fsecret.txt",
  "/%2e%2e/secret.txt",
  "/../secret.txt",
  "/assets/..%2f..%2fsecret.txt",
  "/..%2fapp-secret%2fsecret.txt",
];
const traversals = [];
for (const traversalPath of traversalPaths) {
  const response = await serveApplication(
    new Request(\`http://127.0.0.1:3000\${traversalPath}\`),
    { appRoot },
  );
  traversals.push({
    body: await response.text(),
    path: traversalPath,
    status: response.status,
  });
}

process.stdout.write(JSON.stringify({
  devProxy: {
    doubleSlash: {
      pathname: doubleSlashBody.pathname,
      search: doubleSlashBody.search,
      status: doubleSlashRes.status,
    },
    fetchedUrls,
    normalAsset: {
      pathname: normalAssetBody.pathname,
      status: normalAssetRes.status,
    },
    origin,
    tripleSlash: {
      pathname: tripleSlashBody.pathname,
      status: tripleSlashRes.status,
    },
    unavailableStatus: unavailableRes.status,
  },
  staticFiles: {
    assetBody: await assetRes.text(),
    assetStatus: assetRes.status,
    malformedStatus: malformedRes.status,
    missingAssetStatus: missingAssetRes.status,
    rootBody: await rootRes.text(),
    rootStatus: rootRes.status,
    spaFallbackBody: await spaFallbackRes.text(),
    spaFallbackStatus: spaFallbackRes.status,
    traversals,
  },
}));
`,
        "utf8"
      );

      const { stdout } = await execute("bun", [runner, appRoot], {
        cwd: root,
        timeout: 15_000,
      });
      const report = JSON.parse(stdout) as ServeSecurityReport;

      expect(
        report.devProxy.fetchedUrls.map((href) => new URL(href).origin),
        "all dev proxy fetches stay on Vite origin"
      ).toEqual(report.devProxy.fetchedUrls.map(() => report.devProxy.origin));
      expect(report.devProxy.fetchedUrls.slice(0, 3), "proxied URLs").toEqual([
        `${report.devProxy.origin}//evil.host/steal?token=1`,
        `${report.devProxy.origin}///evil.host/steal`,
        `${report.devProxy.origin}/assets/main.js`,
      ]);
      expect(
        report.devProxy.doubleSlash.status,
        "//evil.host answered by Vite"
      ).toBe(200);
      expect(report.devProxy.doubleSlash.search, "//evil.host search").toBe(
        "?token=1"
      );
      expect(
        report.devProxy.tripleSlash.status,
        "///evil.host answered by Vite"
      ).toBe(200);
      expect(report.devProxy.normalAsset, "normal dev proxy request").toEqual({
        pathname: "/assets/main.js",
        status: 200,
      });
      expect(
        report.devProxy.unavailableStatus,
        "stopped Vite returns 503"
      ).toBe(503);

      expect(report.staticFiles.rootStatus, "root serves index").toBe(200);
      expect(report.staticFiles.rootBody, "root index body").toContain(
        '<div id="root">app</div>'
      );
      expect(report.staticFiles.assetStatus, "asset served").toBe(200);
      expect(report.staticFiles.assetBody, "asset body").toContain(
        "export const ok = true;"
      );
      expect(report.staticFiles.spaFallbackStatus, "SPA route fallback").toBe(
        200
      );
      expect(report.staticFiles.spaFallbackBody, "SPA fallback body").toContain(
        '<div id="root">app</div>'
      );
      expect(report.staticFiles.missingAssetStatus, "missing dotted file").toBe(
        404
      );
      expect(
        report.staticFiles.malformedStatus,
        "malformed percent encoding"
      ).toBe(400);

      for (const attempt of report.staticFiles.traversals) {
        expect(attempt.status, `traversal ${attempt.path} rejected`).toBe(404);
        expect(
          attempt.body,
          `traversal ${attempt.path} does not leak parent secret`
        ).not.toContain("TOP_SECRET");
        expect(
          attempt.body,
          `traversal ${attempt.path} does not leak sibling secret`
        ).not.toContain("SIBLING_SECRET");
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);
});
