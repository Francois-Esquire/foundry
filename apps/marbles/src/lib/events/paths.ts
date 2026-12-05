export interface WorkspaceLocation {
  readonly id: string;
  readonly root: string;
}

const DRIVE = /^(?:(?:\\\\|\/\/)\?[\\/])?([A-Za-z]):[\\/](.*)$/;
const UNC =
  /^(?:(?:\\\\|\/\/)\?[\\/]UNC[\\/]|(?:\\\\|\/\/)(?![\\/]|[?.][\\/]))([^\\/]+)[\\/]([^\\/]+)(?:[\\/](.*))?$/i;
const WIN_SEP = /[\\/]+/;
const POSIX_SEP = /\/+/;

function segmentsOf(rest: string, win: boolean): string[] {
  const segments: string[] = [];
  for (const part of rest.split(win ? WIN_SEP : POSIX_SEP)) {
    if (part === "..") {
      segments.pop();
    } else if (part !== "" && part !== ".") {
      segments.push(win ? part.toLowerCase() : part);
    }
  }
  return segments;
}

function parsePath(raw: string): readonly [string, string[]] | undefined {
  const unc = UNC.exec(raw);
  if (unc !== null) {
    return [
      `unc:${(unc[1] ?? "").toLowerCase()}/${(unc[2] ?? "").toLowerCase()}`,
      segmentsOf(unc[3] ?? "", true),
    ];
  }
  const drive = DRIVE.exec(raw);
  if (drive !== null) {
    return [
      `drive:${(drive[1] ?? "").toLowerCase()}`,
      segmentsOf(drive[2] ?? "", true),
    ];
  }
  if (raw.startsWith("/")) {
    return ["posix:/", segmentsOf(raw.slice(1), false)];
  }
  return undefined;
}

const inside = (
  a: readonly [string, string[]],
  b: readonly [string, string[]]
) =>
  a[0] === b[0] &&
  a[1].length < b[1].length &&
  a[1].every((s, i) => s === b[1][i]);

export const containsPath = (outer: string, inner: string): boolean => {
  const a = parsePath(outer);
  const b = parsePath(inner);
  return a !== undefined && b !== undefined && inside(a, b);
};

export function nearestEnclosingWorkspace(
  root: string,
  candidates: readonly WorkspaceLocation[],
  selfId?: string
): string | undefined {
  const target = parsePath(root);
  if (!target) {
    return undefined;
  }
  let best: readonly [string, number] | undefined;
  for (const c of candidates) {
    const p = c.id === selfId ? undefined : parsePath(c.root);
    if (p && p[1].length > (best?.[1] ?? -1) && inside(p, target)) {
      best = [c.id, p[1].length];
    }
  }
  return best?.[0];
}
