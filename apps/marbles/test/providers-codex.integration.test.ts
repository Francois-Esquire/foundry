import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "bun";
import { expect, it } from "vitest";
import { which } from "~/host/which";
import { codex } from "~/providers/codex";

it("sends native Codex requests to the endpoint and credential selected by the host configuration", async () => {
  const binPath = which("codex");
  expect.assert(binPath);
  const home = mkdtempSync(join(tmpdir(), "codex-proxy-"));
  const received: {
    path: string;
    authorization: string | null;
    proxyHeader: string | null;
  }[] = [];
  using server = serve({
    fetch(request) {
      received.push({
        authorization: request.headers.get("authorization"),
        path: new URL(request.url).pathname,
        proxyHeader: request.headers.get("x-proxy-context"),
      });
      return Response.json(
        { error: { message: "Local fixture ended the turn" } },
        { status: 400 }
      );
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  const openai = crypto.randomUUID();
  const alternate = crypto.randomUUID();
  const url = new URL("selected/v1", server.url).href;
  try {
    for (const [ref, headerKey] of [
      [undefined, undefined],
      ["OPENAI_API_KEY", undefined],
      ["OPENAI_API_KEY", "  "],
      ["CODEX_API_KEY", alternate],
    ] as const) {
      const config = ref
        ? [
            'model_provider = "proxy"',
            "[model_providers.proxy]",
            'name = "Proxy"',
            `base_url = "${url}"`,
            'wire_api = "responses"',
            `env_key = "${ref}"`,
            'env_http_headers = { x-proxy-context = "CODEX_API_KEY" }',
          ].join("\n")
        : `openai_base_url = "${url}"`;
      writeFileSync(join(home, "config.toml"), config);
      const { provider } = codex.create({
        env: {
          ...(headerKey === undefined ? {} : { CODEX_API_KEY: headerKey }),
          CODEX_HOME: home,
          HOME: home,
          OPENAI_API_KEY: openai,
          OPENAI_BASE_URL: new URL("unselected/v1", server.url).href,
          PATH: process.env.PATH ?? "",
        },
        id: "local",
        models: [{ id: "gpt-5.5", kind: "text", modelId: "gpt-5.5" }],
        scope: "workspace",
        settings: { binPath },
      });
      received.length = 0;
      try {
        await expect(
          provider
            .languageModel("gpt-5.5", { workingDirectory: home })
            .doGenerate({
              abortSignal: AbortSignal.timeout(20_000),
              prompt: [
                {
                  content: [{ text: "Offline test", type: "text" }],
                  role: "user",
                },
              ],
            })
        ).rejects.toThrow();
        const requests = received.filter((request) =>
          request.path.endsWith("/responses")
        );
        expect(requests.length).toBeGreaterThan(0);
        for (const request of requests) {
          expect(request.path).toBe("/selected/v1/responses");
          expect(request.proxyHeader === (headerKey?.trim() || null)).toBe(
            true
          );
          expect(
            request.authorization ===
              `Bearer ${ref === "CODEX_API_KEY" ? alternate : openai}`
          ).toBe(true);
        }
      } finally {
        await provider.dispose?.();
      }
    }
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
});
