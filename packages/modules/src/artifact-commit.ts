import type { ArtifactSubstrate } from "@foundry/artifacts";
import type { DomainErrorOptions } from "@foundry/core/errors";
import { ReentrantCallError } from "@foundry/lib/turns";
import { ModuleError } from "./errors";

export class ModuleCrossStoreError extends ModuleError {
  constructor(message: string, options?: DomainErrorOptions) {
    super("cross_store", message, options);
  }
}

export async function assertOwnsArtifactCommit(
  artifacts: Pick<ArtifactSubstrate, "durability" | "transaction">,
  operation: string
): Promise<void> {
  if (artifacts.durability === "host") {
    throw new ModuleCrossStoreError(
      `${operation} was called over an Artifact store whose commits a host transaction may roll back; it commits its Artifact before the registry, so it must own that commit. Call it outside the host transaction.`
    );
  }
  let committed = false;
  try {
    await artifacts.transaction((_artifacts, effects) => {
      effects.afterCommit(() => {
        committed = true;
        return Promise.resolve();
      });
      return Promise.resolve();
    });
  } catch (error) {
    if (error instanceof ReentrantCallError) {
      throw new ModuleCrossStoreError(
        `${operation} was called inside an Artifact transaction; it commits its Artifact before the registry, so it must own that commit. Call it outside the transaction.`,
        { cause: error }
      );
    }
    throw error;
  }
  if (!committed) {
    throw new ModuleCrossStoreError(
      `${operation} was called inside an Artifact transaction; it commits its Artifact before the registry, so it must own that commit. Call it outside the transaction.`
    );
  }
}
