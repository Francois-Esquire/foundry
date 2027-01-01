import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { ContainerMount } from "../containers/driver";
import { SandboxError } from "../errors";
import { isWithin } from "./safe-fs";

export interface ResolvedHostMount {
  readonly access: "read-only" | "read-write";
  readonly executable?: boolean;
  readonly id: string;
  readonly source: string;
  readonly target: string;
}

async function resolveTrustedRoots(
  allowedRoots: readonly string[]
): Promise<readonly string[]> {
  if (allowedRoots.length === 0) {
    throw new SandboxError(
      "invalid_contract",
      "Host directory mounts require a trusted host-root allowlist"
    );
  }
  return await Promise.all(
    allowedRoots.map(async (root) => {
      if (!isAbsolute(root)) {
        throw new SandboxError(
          "invalid_contract",
          "Host mount roots must be absolute"
        );
      }
      return realpath(resolve(root));
    })
  );
}

export async function resolveHostMountSpecs(
  mounts: readonly ContainerMount[],
  allowedRoots: readonly string[],
  allowedRootsById?: Readonly<Record<string, readonly string[]>>
): Promise<readonly ResolvedHostMount[]> {
  if (mounts.length === 0) {
    return Object.freeze([]);
  }
  const hasGeneralMount = mounts.some(
    (mount) =>
      !(
        allowedRootsById !== undefined &&
        Object.hasOwn(allowedRootsById, mount.id) &&
        allowedRootsById[mount.id] !== undefined
      )
  );
  const generalRoots = hasGeneralMount
    ? await resolveTrustedRoots(allowedRoots)
    : [];
  const scopedRoots = new Map<string, readonly string[]>();
  const resolved: ResolvedHostMount[] = [];
  for (const mount of mounts) {
    if (mount.source.kind !== "host-directory") {
      throw new SandboxError(
        "unsupported",
        `host mount resolver does not support "${mount.source.kind}" mount "${mount.id}"`
      );
    }
    if (!isAbsolute(mount.source.path)) {
      throw new SandboxError(
        "invalid_contract",
        `sandbox mount "${mount.id}" source must be absolute`
      );
    }
    const source = await realpath(resolve(mount.source.path));
    const metadata = await stat(source);
    if (!metadata.isDirectory()) {
      throw new SandboxError(
        "invalid_contract",
        `sandbox mount "${mount.id}" source must be a directory`
      );
    }
    const perId =
      allowedRootsById !== undefined &&
      Object.hasOwn(allowedRootsById, mount.id)
        ? allowedRootsById[mount.id]
        : undefined;
    let roots = generalRoots;
    if (perId !== undefined) {
      const cached = scopedRoots.get(mount.id);
      if (cached === undefined) {
        roots = await resolveTrustedRoots(perId);
        scopedRoots.set(mount.id, roots);
      } else {
        roots = cached;
      }
    }
    if (!roots.some((root) => isWithin(root, source))) {
      throw new SandboxError(
        "invalid_contract",
        `sandbox mount "${mount.id}" escapes the trusted host roots`
      );
    }
    resolved.push(
      Object.freeze({
        access: mount.access,
        ...(mount.executable === undefined
          ? {}
          : { executable: mount.executable }),
        id: mount.id,
        source,
        target: mount.target,
      })
    );
  }
  return Object.freeze(resolved);
}
