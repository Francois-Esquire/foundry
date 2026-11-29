import type {
  ArtifactStore,
  TransactionalArtifactStore,
} from "@foundry/artifacts/store";

export function isTransactional(
  store: ArtifactStore
): store is TransactionalArtifactStore {
  return store.transaction !== undefined;
}
