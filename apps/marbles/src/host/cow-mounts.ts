import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  realpathSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SandboxError } from "@foundry/sandbox";
import { cowMountsDirPath } from "~/paths";

const STICKY_BIT_MASK = 0o1000;
const WORLD_WRITE_MASK = 0o002;

function resolveCanonicalSync(target: string): string {
  const resolved = resolve(target);
  let current = resolved;
  for (;;) {
    try {
      const realAncestor = realpathSync(current);
      const tail = relative(current, resolved);
      return tail === "" ? realAncestor : join(realAncestor, tail);
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return resolved;
      }
      current = parent;
    }
  }
}

function isSafeCandidateDirSync(candidate: string): boolean {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(candidate);
  } catch {
    return true;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    return false;
  }
  if (typeof process.getuid !== "function") {
    return true;
  }
  // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode bitmask checks sticky bit.
  const isSticky = (info.mode & STICKY_BIT_MASK) !== 0;
  // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode bitmask checks world-writable bit.
  const isWorldWritable = (info.mode & WORLD_WRITE_MASK) !== 0;
  const isRootSticky = info.uid === 0 && isSticky;
  const isOwnedPrivate = info.uid === process.getuid() && !isWorldWritable;
  if (!(isRootSticky || isOwnedPrivate)) {
    return false;
  }
  try {
    // biome-ignore lint/suspicious/noBitwiseOperators: POSIX access mode bitmask checks directory write and traverse permissions.
    accessSync(candidate, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isWithinPath(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    !(
      rel === ".." ||
      rel.startsWith(`..${sep}`) ||
      rel.startsWith("../") ||
      isAbsolute(rel)
    )
  );
}

function cowMountCandidates(
  dataDir: string | undefined,
  excludedRoots: readonly string[]
): readonly string[] {
  const canonicalExcluded = excludedRoots.map(resolveCanonicalSync);
  const uidSuffix =
    typeof process.getuid === "function" ? `-${String(process.getuid())}` : "";
  const tempName = `marbles-cow-mounts${uidSuffix}`;
  const raw = [
    ...(dataDir === undefined ? [] : [cowMountsDirPath(dataDir)]),
    join(homedir(), ".cache", "marbles", "cow-mounts"),
    join(tmpdir(), tempName),
    ...(process.platform === "win32"
      ? []
      : [join("/var/tmp", tempName), join("/tmp", tempName)]),
  ];
  return raw.filter((candidate) => {
    const canonicalCandidate = resolveCanonicalSync(candidate);
    const insideExcluded = canonicalExcluded.some((root) =>
      isWithinPath(root, canonicalCandidate)
    );
    return !insideExcluded && isSafeCandidateDirSync(candidate);
  });
}

export function selectCowMountRoot(
  dataDir: string | undefined,
  excludedRoots: readonly string[] = []
): string {
  const [candidate] = cowMountCandidates(dataDir, excludedRoots);
  if (candidate === undefined) {
    throw new SandboxError(
      "invalid_contract",
      "no safe copy-on-write staging root is available outside the mounted workspace roots"
    );
  }
  return candidate;
}

export function tryPrepareCowMountRoot(
  dataDir: string | undefined,
  excludedRoots: readonly string[] = []
): string | undefined {
  for (const candidate of cowMountCandidates(dataDir, excludedRoots)) {
    try {
      mkdirSync(candidate, { mode: 0o700, recursive: true });
    } catch {
      continue;
    }
    if (isSafeCandidateDirSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function prepareCowMountRoot(
  dataDir: string | undefined,
  excludedRoots: readonly string[] = []
): string {
  const prepared = tryPrepareCowMountRoot(dataDir, excludedRoots);
  if (prepared === undefined) {
    throw new SandboxError(
      "invalid_contract",
      "no writable copy-on-write staging root is available outside the mounted workspace roots"
    );
  }
  return prepared;
}

export function isCandidateOutsideRoots(
  candidate: string,
  excludedRoots: readonly string[]
): boolean {
  const canonicalCandidate = resolveCanonicalSync(candidate);
  return !excludedRoots
    .map(resolveCanonicalSync)
    .some((root) => isWithinPath(root, canonicalCandidate));
}
