import { sha256Hex } from "@foundry/lib/digest";
import type {
  WorkspaceCatalogChange,
  WorkspaceChange,
  WorkspaceEntry,
  WorkspaceExtension,
  WorkspaceFile,
  Workspaces,
} from "@foundry/workspaces";

export const paths = (entries: readonly WorkspaceEntry[]) =>
  entries.map((entry) => entry.path);

export function fileAt(
  files: readonly WorkspaceEntry[],
  path: string
): WorkspaceFile {
  const found = files.find((entry) => entry.path === path);
  if (found?.type !== "file") {
    throw new Error(`no file at ${path}`);
  }
  return found;
}

export function changes(hub: { on: Workspaces["on"] }) {
  const seen: WorkspaceChange[] = [];
  const waiters: {
    readonly match: (change: WorkspaceChange) => boolean;
    readonly resolve: (change: WorkspaceChange) => void;
  }[] = [];
  hub.on("change", (change) => {
    seen.push(change);
    for (const waiter of [...waiters]) {
      if (waiter.match(change)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(change);
      }
    }
  });
  return {
    next(
      action: WorkspaceChange["action"],
      path: string
    ): Promise<WorkspaceChange> {
      const { promise, resolve } = Promise.withResolvers<WorkspaceChange>();
      waiters.push({
        match: (change) =>
          change.action === action && change.entry.path === path,
        resolve,
      });
      return promise;
    },
    seen,
  };
}

export function memorySource(
  files: Record<string, string>
): WorkspaceExtension<{ readonly mem: string }> {
  return {
    applies: (registration) => registration.source.kind === "mem",
    identify: ({ mem }) => ({
      name: mem,
      source: { kind: "mem", path: `mem:${mem}`, sourceId: mem },
    }),
    name: "mem",
    ref: "mem",
    source: () => ({
      scan: () =>
        Promise.all(
          Object.entries(files).map(async ([path, text]) => ({
            bytes: new TextEncoder().encode(text).byteLength,
            digest: await sha256Hex(text),
            extension: "md",
            kind: "document" as const,
            mime: "text/markdown",
            name: path,
            path,
            type: "file" as const,
          }))
        ),
    }),
  };
}

export function catalogChange(
  parts: Partial<WorkspaceCatalogChange>
): WorkspaceCatalogChange {
  return { deleted: [], inserted: [], updated: [], ...parts };
}
