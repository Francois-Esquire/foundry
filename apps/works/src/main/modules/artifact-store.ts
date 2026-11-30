import { AsyncLocalStorage } from "node:async_hooks";
import {
  type ArtifactOperations,
  type ArtifactSubstrate,
  Artifacts,
  type BlobFiles,
} from "@foundry/artifacts";
import type { ArtifactStore } from "@foundry/artifacts/store";
import type { Authorization } from "@foundry/authorization";
import type { AuthorizationStore } from "@foundry/authorization/store";
import { Modules } from "@foundry/modules";
import {
  type ArtifactModuleStore,
  createArtifactModuleStore,
} from "./store/artifact";

type Effects = Parameters<Parameters<ArtifactSubstrate["transaction"]>[0]>[1];

interface ActiveTransaction {
  readonly effects: Effects;
  failed?: { readonly error: unknown };
  open: boolean;
  readonly ops: ArtifactOperations;
}

export interface ModulePersistence {
  readonly artifacts: ArtifactSubstrate;
  readonly authorization: Authorization;
  readonly moduleArtifacts: ArtifactModuleStore["moduleArtifacts"];
  readonly modules: Modules;
  readonly store: ArtifactModuleStore;
}

export interface ModulePersistenceOptions {
  readonly authorization?: Authorization;
  readonly authorizationStore?: AuthorizationStore;
  readonly files?: BlobFiles;
  readonly maxFileBytes?: number;
}

const persistence = new WeakMap<ArtifactStore, ModulePersistence>();

function transactionalArtifacts(base: Artifacts): ArtifactSubstrate {
  const active = new AsyncLocalStorage<ActiveTransaction>();

  function current(): ActiveTransaction | undefined {
    const scope = active.getStore();
    return scope?.open ? scope : undefined;
  }

  function activeOps(): ArtifactOperations {
    return current()?.ops ?? base;
  }

  async function inTransaction<T>(
    work: (ops: ArtifactOperations, effects: Effects) => Promise<T>
  ): Promise<T> {
    const joined = current();
    if (joined) {
      try {
        return await work(joined.ops, joined.effects);
      } catch (error) {
        joined.failed ??= { error };
        throw error;
      }
    }
    return base.transaction(async (ops, effects) => {
      const scope: ActiveTransaction = { effects, open: true, ops };
      try {
        const result = await active.run(scope, () => work(ops, effects));
        if (scope.failed) {
          throw scope.failed.error;
        }
        return result;
      } finally {
        scope.open = false;
      }
    });
  }

  return {
    archive: (id) => activeOps().archive(id),
    bind: (apply) => base.bind(apply),
    clearFailedContent: (input) => activeOps().clearFailedContent(input),
    create: (input) => activeOps().create(input),
    delete: (id) => activeOps().delete(id),
    deleteContent: (input) => activeOps().deleteContent(input),
    fork: (input) => activeOps().fork(input),
    freeze: (id, option) => activeOps().freeze(id, option),
    get: (id) => activeOps().get(id),
    getContent: (selector) => activeOps().getContent(selector),
    list: (input) => activeOps().list(input),
    listContents: (id, input) => activeOps().listContents(id, input),
    observe: (changed) => base.observe(changed),
    patchArtifactMetadata: (id, patch) =>
      activeOps().patchArtifactMetadata(id, patch),
    readFile: (id, path) => activeOps().readFile(id, path),
    readFileRange: (id, path, range) =>
      activeOps().readFileRange(id, path, range),
    readNamedRoot: (id, name) => activeOps().readNamedRoot(id, name),
    readRoot: (id) => activeOps().readRoot(id),
    readThumbnail: (id) => activeOps().readThumbnail(id),
    recover: (options) => base.recover(options),
    rename: (id, name) => activeOps().rename(id, name),
    revise: (input) => activeOps().revise(input),
    select: (input) => activeOps().select(input),
    setMetadata: (id, patch) => activeOps().setMetadata(id, patch),
    sweep: (input) => activeOps().sweep(input),
    tag: (id, tag) => activeOps().tag(id, tag),
    transaction: (work) => inTransaction(work),
    unarchive: (id) => activeOps().unarchive(id),
    write: (input) => activeOps().write(input),
  };
}

export function modulePersistence(
  store: ArtifactStore,
  options?: ModulePersistenceOptions
): ModulePersistence {
  let found = persistence.get(store);
  if (found && options) {
    throw new Error("Module persistence is already composed for this store");
  }
  if (!found) {
    const base = new Artifacts({
      store,
      ...(options?.files === undefined ? {} : { files: options.files }),
      ...(options?.maxFileBytes === undefined
        ? {}
        : { maxFileBytes: options.maxFileBytes }),
    });
    const artifacts = transactionalArtifacts(base);
    const moduleStore = createArtifactModuleStore(artifacts, {
      skipped: (error) =>
        process.stderr.write(`Module records skipped: ${error.message}\n`),
    });
    const modules = new Modules({
      artifactOfContent: async (contentId) =>
        (await artifacts.getContent(contentId))?.artifactId ?? null,
      ...(options?.authorization === undefined
        ? {}
        : { authorization: options.authorization }),
      ...(options?.authorizationStore === undefined
        ? {}
        : { authorizationStore: options.authorizationStore }),
      store: moduleStore,
    });
    found = Object.freeze({
      artifacts,
      authorization: modules.authorization,
      moduleArtifacts: () => moduleStore.moduleArtifacts(),
      modules,
      store: moduleStore,
    });
    persistence.set(store, found);
  }
  return found;
}
