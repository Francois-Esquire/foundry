export const WORKSPACE_METHODS = [
  "createFile",
  "entries",
  "files",
  "read",
  "refresh",
  "registration",
  "save",
  "scan",
  "summary",
] as const;

export const DISPOSE_EPHEMERAL_WORKSPACE = Symbol.for(
  "marbles.workspace.disposeEphemeral"
);

type WorkspaceMethod = (...args: unknown[]) => Promise<unknown>;

export function bindWorkspaceMethods(
  target: Record<string | symbol, unknown>,
  load: () => Promise<object>
): void {
  for (const name of WORKSPACE_METHODS) {
    target[name] = async (...args: unknown[]) => {
      const ws = await load();
      return (Reflect.get(ws, name) as WorkspaceMethod).apply(ws, args);
    };
  }
}
