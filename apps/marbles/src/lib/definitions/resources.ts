export type ResourceKind =
  | "artifact"
  | "run"
  | "sandbox"
  | "session"
  | "task"
  | "workspace";

export interface ResourceRef<K extends ResourceKind = ResourceKind> {
  readonly id: string;
  readonly kind: K;
}

export class ResourceNotFoundError extends Error {
  override readonly name = "ResourceNotFoundError";
}
