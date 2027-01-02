const listeners = new Set<(workspaceId: string) => void>();

export function emitResourceChange(workspaceId: string): void {
  for (const listener of listeners) {
    listener(workspaceId);
  }
}

export function onResourceChange(
  listener: (workspaceId: string) => void
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
