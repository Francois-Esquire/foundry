import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Archive, JSONC, serve, spawn } from "bun";

export const PACKAGE_ROOT = resolve(import.meta.dirname, "../..");
export const REPO_ROOT = resolve(PACKAGE_ROOT, "../..");

interface LockfileShape {
  packages?: Record<string, unknown[]>;
}

function collectFiles(
  dir: string,
  prefix: string,
  out: Record<string, Uint8Array>
): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      collectFiles(full, rel, out);
    } else if (entry.isFile()) {
      out[rel] = readFileSync(full);
    }
  }
}

function findCachedPackageDir(
  cacheDir: string,
  name: string,
  version: string
): string | undefined {
  const defaultDir = join(cacheDir, `${name}@${version}@@@1`);
  if (existsSync(join(defaultDir, "package.json"))) {
    return defaultDir;
  }
  const slash = name.lastIndexOf("/");
  const parent = slash > 0 ? join(cacheDir, name.slice(0, slash)) : cacheDir;
  const base = slash > 0 ? name.slice(slash + 1) : name;
  if (!existsSync(parent)) {
    return undefined;
  }
  const prefix = `${base}@${version}@@@`;
  for (const entry of readdirSync(parent)) {
    if (entry.startsWith(prefix)) {
      const candidate = join(parent, entry);
      if (existsSync(join(candidate, "package.json"))) {
        return candidate;
      }
    }
  }
  return undefined;
}

function indexLockedPackages(
  repoRoot: string,
  cacheDir: string
): Map<string, Map<string, string>> {
  const lock = JSONC.parse(
    readFileSync(join(repoRoot, "bun.lock"), "utf8")
  ) as LockfileShape;
  const registry = new Map<string, Map<string, string>>();
  for (const entry of Object.values(lock.packages ?? {})) {
    const [id] = entry;
    if (typeof id !== "string" || id.includes("@workspace:")) {
      continue;
    }
    const at = id.lastIndexOf("@");
    if (at <= 0) {
      continue;
    }
    const name = id.slice(0, at);
    const version = id.slice(at + 1);
    const pkgCache = findCachedPackageDir(cacheDir, name, version);
    if (!pkgCache) {
      continue;
    }
    let versions = registry.get(name);
    if (versions === undefined) {
      versions = new Map();
      registry.set(name, versions);
    }
    versions.set(version, pkgCache);
  }
  return registry;
}

export async function installFromLockedCache(
  consumerDir: string,
  repoRoot: string
): Promise<void> {
  const hostCacheDir = execFileSync("bun", ["pm", "cache"], {
    encoding: "utf8",
  }).trim();
  const registry = indexLockedPackages(repoRoot, hostCacheDir);
  const tarballs = new Map<string, Uint8Array>();

  const server = serve({
    async fetch(req) {
      const url = new URL(req.url);
      const path = decodeURIComponent(url.pathname);
      if (path.startsWith("/-/")) {
        const key = path.slice(3, -4);
        let bytes = tarballs.get(key);
        if (!bytes) {
          const split = key.lastIndexOf("/");
          const name = key.slice(0, split);
          const version = key.slice(split + 1);
          const pkgCache = registry.get(name)?.get(version);
          if (!pkgCache) {
            return new Response("Not found", { status: 404 });
          }
          const files: Record<string, Uint8Array> = {};
          collectFiles(pkgCache, "package", files);
          bytes = await new Archive(files, { compress: "gzip" }).bytes();
          tarballs.set(key, bytes);
        }
        return new Response(new Uint8Array(bytes), {
          headers: { "content-type": "application/gzip" },
        });
      }
      const name = path.slice(1);
      const versions = registry.get(name);
      if (!versions) {
        return new Response("Not found", { status: 404 });
      }
      const versionsObj: Record<string, unknown> = {};
      let latest = "";
      for (const [ver, pkgCache] of versions) {
        latest = ver;
        const manifest = JSON.parse(
          readFileSync(join(pkgCache, "package.json"), "utf8")
        ) as Record<string, unknown>;
        versionsObj[ver] = {
          ...manifest,
          dist: {
            tarball: `${url.origin}/-/${encodeURIComponent(name)}/${ver}.tgz`,
          },
        };
      }
      return Response.json({
        "dist-tags": { latest },
        name,
        versions: versionsObj,
      });
    },
    hostname: "127.0.0.1",
    port: 0,
  });

  const isolatedCache = mkdtempSync(join(tmpdir(), "bun-locked-cache-"));
  try {
    const proc = spawn(
      ["bun", "install", "--ignore-scripts", `--registry=${server.url.origin}`],
      {
        cwd: consumerDir,
        env: { ...process.env, BUN_INSTALL_CACHE_DIR: isolatedCache },
        stderr: "pipe",
        stdout: "pipe",
      }
    );
    const code = await proc.exited;
    if (code !== 0) {
      const stderr = await new Response(proc.stderr).text();
      throw new Error(
        `bun install failed with exit code ${code}:\n${stderr.trim()}`
      );
    }
  } finally {
    await server.stop(true);
    rmSync(isolatedCache, { force: true, recursive: true });
  }
}

export function run(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  try {
    return execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      env,
      timeout: 120_000,
    });
  } catch (error) {
    if (error && typeof error === "object" && "stdout" in error) {
      process.stderr.write(String(error.stdout));
    }
    throw error;
  }
}

export interface PackedConsumer {
  readonly archive: string;
  readonly installed: string;
}

export async function installPackedConsumer(
  consumer: string,
  name: string,
  dependencies: Readonly<Record<string, string>> = {}
): Promise<PackedConsumer> {
  const archive = process.env.PACKAGE_TARBALL ?? join(consumer, "package.tgz");
  if (!process.env.PACKAGE_TARBALL) {
    run(
      "bun",
      ["pm", "pack", "--ignore-scripts", "--filename", archive],
      PACKAGE_ROOT
    );
  }
  const { packageExtensions } = JSON.parse(
    readFileSync(join(REPO_ROOT, "package.json"), "utf8")
  );
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({
      dependencies: {
        "@foundry.sh/marbles": `file:${archive}`,
        ...dependencies,
      },
      name,
      packageExtensions,
      private: true,
      type: "module",
    })
  );
  await installFromLockedCache(consumer, REPO_ROOT);
  return {
    archive,
    installed: join(consumer, "node_modules/@foundry.sh/marbles"),
  };
}
