import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DIST_SUBDIRS = new Set(["chunks", "providers", "workers"]);

export function isInDistSubdir(moduleUrl: string): boolean {
  if (moduleUrl.endsWith(".ts")) {
    return false;
  }
  return DIST_SUBDIRS.has(basename(dirname(fileURLToPath(moduleUrl))));
}

export function distUrl(moduleUrl: string, relativeToDist: string): URL {
  const prefix = isInDistSubdir(moduleUrl) ? "../" : "./";
  return new URL(`${prefix}${relativeToDist}`, moduleUrl);
}
