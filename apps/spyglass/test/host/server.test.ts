import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startServer } from "../../src/host/server";

let root = "";
let output = "";
let viewer = "";
let server: ReturnType<typeof startServer>;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "spyglass-server-"));
  output = join(root, "output");
  viewer = join(root, "viewer");
  mkdirSync(output, { recursive: true });
  mkdirSync(viewer, { recursive: true });
  writeFileSync(join(root, "secret.txt"), "top-secret");
  writeFileSync(join(output, "manifest.json"), '{"schemaVersion":5}');
  writeFileSync(join(viewer, "index.html"), "<!doctype html><p>ok</p>");
  server = startServer({ output, port: 0, viewer });
});

afterAll(() => {
  server?.stop(true);
  if (root) {
    rmSync(root, { force: true, recursive: true });
  }
});

describe("Spyglass local HTTP server security guards", () => {
  it("serves viewer and dataset over GET and HEAD while rejecting traversal, bad hosts, bad paths, and writes", async () => {
    const base = `http://127.0.0.1:${server.port}`;

    const ok = await fetch(`${base}/data/manifest.json`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(await ok.text()).toBe('{"schemaVersion":5}');

    const head = await fetch(`${base}/data/manifest.json`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");

    const post = await fetch(`${base}/data/manifest.json`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");

    const badHost = await fetch(`${base}/`, {
      headers: { host: "evil.example" },
    });
    expect(badHost.status).toBe(403);

    const traversal = await fetch(`${base}/data/%2e%2e/secret.txt`);
    expect(traversal.status).toBe(404);

    const backslash = await fetch(`${base}/data/%5csecret.txt`);
    expect(backslash.status).toBe(400);

    const badEncoding = await fetch(`${base}/data/%E0%A4%A`);
    expect(badEncoding.status).toBe(400);
  });
});
