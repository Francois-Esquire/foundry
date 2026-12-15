import type { ArtifactId, ContentId } from "@foundry/artifacts";
import { Authorization } from "@foundry/authorization";
import type { AuthorizationStore } from "@foundry/authorization/store";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import type { Page, PageInput } from "@foundry/core/pagination";
import { type CommitEffects, runAfterCommit } from "@foundry/core/storage";
import { canonicalizeJson } from "@foundry/lib/json";
import { byCodeUnit } from "@foundry/lib/ordering";
import { pageLimit } from "@foundry/lib/pagination";
import type { Timestamp } from "@foundry/lib/time";
import { ReentrantCallError, Turns } from "@foundry/lib/turns";

import type {
  Installation,
  InstallationId,
  Module,
  ModuleId,
  ModuleVersion,
  RuntimeInstanceId,
} from "./domain";
import { createDisabledInstallation, MAX_START_ATTEMPTS } from "./domain";
import {
  ModuleNotFoundError,
  ModuleStoreConflictError,
  ModuleStoreNotFoundError,
} from "./errors";
import {
  installationGrantsFrom,
  MODULE_CAPABILITY_ACTION,
  moduleInstallationPrincipal,
} from "./grants";
import type { ModuleManifest } from "./manifest";
import {
  allManifests,
  copyInstallation,
  copyModule,
  everything,
  MODULE_SHAPE as MODULE,
  mapPageErrors,
  ownedInput,
  PAGE_SHAPE as PAGE,
  TARGET_SHAPE as TARGET,
  TRANSITION_SHAPE as TRANSITION,
  VERSION_SHAPE as VERSION,
  withoutTransaction,
} from "./module-input";
import { page } from "./page";
import type {
  InstallationFields,
  InstallationGrant,
  InstallationIn,
  RetainedManifest,
  StoredInstallation,
} from "./records";
import type {
  ModuleStore,
  ModuleStoreDurability,
  ModuleStoreWrite,
} from "./store";
import { MemoryModuleStore } from "./store/memory";

export type { InstallationGrant, RetainedManifest } from "./records";

export interface ModuleGatewayContext {
  readonly grants: readonly InstallationGrant[];
  readonly installation: Installation;
}

export interface RegisterModuleInput {
  readonly module: Module;
}

export interface RetainManifestInput extends RetainedManifest {
  readonly module: Module;
}

export type SelectedVersion = Pick<
  ModuleVersion,
  "moduleId" | "artifactId" | "contentId"
>;

export interface ListInstallationsInput extends PageInput {
  readonly moduleId?: ModuleId;
}

export interface ListRetainedManifestsInput extends PageInput {
  readonly moduleId?: ModuleId;
}

export interface CreateInstallationInput {
  readonly id: InstallationId;
  readonly now: Timestamp;
  readonly version: SelectedVersion;
}

export interface InstallationTransitionInput {
  readonly expectedGeneration: number;
  readonly installationId: InstallationId;
  readonly now: Timestamp;
}

export interface HeldInstallationInput extends InstallationTransitionInput {
  readonly holder: string;
}

export interface StartInstallationInput extends HeldInstallationInput {
  readonly by: "user" | "automatic";
  readonly leaseExpiresAt: Timestamp | null;
}

export type StopInstallationCause = "user" | "release" | "failure" | "takeover";

export interface StopInstallationInput extends HeldInstallationInput {
  readonly by: StopInstallationCause;
  readonly expectedHolder?: string | null;
  readonly expectedLeaseExpiresAt?: Timestamp | null;
  readonly leaseExpiresAt: Timestamp | null;
}

export type SettleInstallationInput = HeldInstallationInput &
  (
    | {
        readonly to: "active";
        readonly leaseExpiresAt: Timestamp | null;
        readonly runtimeInstanceId: RuntimeInstanceId;
      }
    | { readonly to: "detached" | "stopped" }
  );

export interface AttachInstallationInput extends HeldInstallationInput {
  readonly expectedHolder: string | null;
  readonly expectedLeaseExpiresAt: Timestamp | null;
  readonly leaseExpiresAt: Timestamp | null;
  readonly runtimeInstanceId: RuntimeInstanceId;
}

export interface RenewInstallationLeaseInput extends HeldInstallationInput {
  readonly leaseExpiresAt: Timestamp | null;
}

export interface SelectInstallationVersionInput
  extends InstallationTransitionInput {
  readonly version: SelectedVersion;
}

export interface SetInstallationContainerIdInput
  extends InstallationTransitionInput {
  readonly containerId: string | null;
}

export interface DeleteInstallationInput {
  readonly expectedGeneration: number;
  readonly holder?: string;
  readonly installationId: InstallationId;
}

export interface DeleteModuleInput {
  readonly moduleId: ModuleId;
}

export interface ModulesOptions {
  readonly artifactOfContent?: (
    contentId: ContentId
  ) => Promise<ArtifactId | null>;
  readonly authorization?: Authorization;
  readonly authorizationStore?: AuthorizationStore;
  readonly store?: ModuleStore;
}

export type ModuleCommand = Exclude<
  keyof Modules,
  "durability" | "transaction"
>;

export type ModuleUnit<Command extends ModuleCommand> = Pick<
  Modules,
  Command
> & {
  readonly durability?: ModuleStoreDurability;
  transaction<T>(
    work: (
      registry: Pick<Modules, Command>,
      effects: CommitEffects
    ) => Promise<T>
  ): Promise<T>;
};

export type ModuleCommands = ModuleUnit<ModuleCommand>;

const REENTRY =
  "Modules was called from inside its own transaction; use the Modules instance passed to the transaction's work instead";

const NESTED =
  "Modules.transaction was called on a Modules instance bound to a transaction, and transactions do not nest; use the Modules instance passed to the transaction's work instead";

const SETTLED =
  "Modules transaction has settled; register an effect while its work runs";

const BOUND = new WeakSet<Modules>();

export class Modules {
  readonly authorization: Authorization;
  readonly durability: ModuleStoreDurability;
  readonly #authorizationStore: AuthorizationStore | undefined;
  readonly #store: ModuleStore;
  readonly #artifactOfContent: ModulesOptions["artifactOfContent"];
  readonly #turns = new Turns(REENTRY);

  constructor(options: ModulesOptions = {}) {
    this.#store = options.store ?? new MemoryModuleStore();
    this.#artifactOfContent = options.artifactOfContent;
    this.durability = this.#store.durability ?? "commit";
    if (options.authorization !== undefined) {
      this.authorization = options.authorization;
      this.#authorizationStore = options.authorizationStore;
    } else if (options.authorizationStore !== undefined) {
      this.#authorizationStore = options.authorizationStore;
      this.authorization = new Authorization({
        store: options.authorizationStore,
      });
    } else if (this.#store.openAuthorizationStore === undefined) {
      const authStore = new MemoryAuthorizationStore();
      this.#authorizationStore = authStore;
      this.authorization = new Authorization({ store: authStore });
    } else {
      const authStore = this.#store.openAuthorizationStore();
      this.#authorizationStore = authStore;
      this.authorization = new Authorization({ store: authStore });
    }
  }

  static #boundTo(
    view: ModuleStore,
    durability: ModuleStoreDurability,
    artifactOfContent: ModulesOptions["artifactOfContent"],
    authorization: Authorization
  ): Modules {
    const registry = new Modules({
      authorization,
      store: withoutTransaction(view, durability),
      ...(artifactOfContent === undefined ? {} : { artifactOfContent }),
    });
    BOUND.add(registry);
    return registry;
  }

  async transaction<T>(
    work: (registry: Modules, effects: CommitEffects) => Promise<T>
  ): Promise<T> {
    if (BOUND.has(this)) {
      throw new ReentrantCallError(NESTED);
    }
    const callbacks: (() => Promise<void>)[] = [];
    let open = true;
    const effects: CommitEffects = {
      afterCommit(effect) {
        if (!open) {
          throw new Error(SETTLED);
        }
        callbacks.push(effect);
      },
    };
    const rollsBack = this.#store.transaction !== undefined;
    const txDurability = rollsBack ? "host" : this.durability;
    let result: T;
    try {
      result = await this.#runInTransaction(
        txDurability,
        rollsBack,
        effects,
        work
      );
    } catch (error) {
      open = false;
      if (!rollsBack) {
        await runAfterCommit(callbacks).catch((effectError: unknown) => {
          throw new AggregateError(
            [error, effectError],
            "Modules transaction work failed after its commits landed, and so did their effects"
          );
        });
      }
      throw error;
    }
    open = false;
    await runAfterCommit(callbacks);
    return result;
  }

  async registerModule(input: RegisterModuleInput): Promise<Module> {
    const { module } = ownedInput<RegisterModuleInput>(input, {
      module: MODULE,
    });
    return await this.#exclusive(async (store) => {
      const registration = await registrationOf(store, module);
      if (registration.write !== undefined) {
        await store.commit(registration.write);
      }
      return copyModule(registration.module);
    });
  }

  async retainManifest(input: RetainManifestInput): Promise<void> {
    const { contentId, manifest, module } = ownedInput<RetainManifestInput>(
      input,
      { contentId: "value", manifest: "data", module: MODULE }
    );
    return await this.#exclusive(async (store) => {
      const registration = await registrationOf(store, module);
      const existing = await store.getManifest(contentId);
      if (
        existing !== null &&
        (existing.moduleId !== module.id ||
          canonicalizeJson(existing.manifest) !== canonicalizeJson(manifest))
      ) {
        throw new ModuleStoreConflictError(
          `Content ${contentId} already retains a different manifest`
        );
      }
      const write: ModuleStoreWrite = {
        ...registration.write,
        ...(existing === null
          ? { putManifests: [{ contentId, manifest, moduleId: module.id }] }
          : {}),
      };
      if (Object.keys(write).length > 0) {
        await store.commit(write);
      }
    });
  }

  async getRetainedManifest(
    contentId: ContentId
  ): Promise<ModuleManifest | null> {
    return (await this.#store.getManifest(contentId))?.manifest ?? null;
  }

  async listRetainedManifests(): Promise<readonly RetainedManifest[]> {
    const items = await allManifests(this.#store);
    return items
      .toSorted(byCodeUnit((stored) => stored.contentId))
      .map(({ contentId, manifest }) => Object.freeze({ contentId, manifest }));
  }

  async listRetainedManifestsPage(
    input: ListRetainedManifestsInput = {}
  ): Promise<Page<RetainedManifest>> {
    const { moduleId, ...pageInput } = ownedInput<ListRetainedManifestsInput>(
      input,
      { ...PAGE, moduleId: "value" }
    );
    return await this.#consistent(async (store) => {
      const { listManifestsPage } = store;
      if (listManifestsPage !== undefined) {
        const result = await mapPageErrors(() =>
          listManifestsPage.call(store, {
            ...(pageInput.cursor === undefined
              ? {}
              : { cursor: pageInput.cursor }),
            limit: pageLimit(pageInput.limit, { max: 100 }),
            ...(moduleId === undefined ? {} : { moduleId }),
          })
        );
        return Object.freeze({
          ...result,
          items: Object.freeze(
            result.items.map(({ contentId, manifest }) =>
              Object.freeze({ contentId, manifest })
            )
          ),
        });
      }
      return page(
        (await store.listManifests(moduleId === undefined ? {} : { moduleId }))
          .map(({ contentId, manifest }) =>
            Object.freeze({ contentId, manifest })
          )
          .toSorted(byCodeUnit((retained) => retained.contentId)),
        pageInput,
        (retained) => retained.contentId,
        (retained) => retained
      );
    });
  }

  async dropRetainedManifest(contentId: ContentId): Promise<void> {
    const owned = structuredClone(contentId);
    return await this.#exclusive((store) =>
      store.commit({ deleteManifests: [owned] })
    );
  }

  async getModule(moduleId: ModuleId): Promise<Module | null> {
    const module = await this.#store.getModule(moduleId);
    return module === null ? null : copyModule(module);
  }

  async listModules(input: PageInput = {}): Promise<Page<Module>> {
    const owned = ownedInput<PageInput>(input, PAGE);
    return await this.#consistent(async (store) => {
      const { listModulesPage } = store;
      if (listModulesPage !== undefined) {
        const result = await mapPageErrors(() =>
          listModulesPage.call(store, {
            ...(owned.cursor === undefined ? {} : { cursor: owned.cursor }),
            limit: pageLimit(owned.limit, { max: 100 }),
          })
        );
        return Object.freeze({
          ...result,
          items: Object.freeze(result.items.map(copyModule)),
        });
      }
      return page(
        (await everything((query) => store.listModules(query))).sort(
          byCodeUnit((module) => module.id)
        ),
        owned,
        (module) => module.id,
        copyModule
      );
    });
  }

  async deleteModule(input: DeleteModuleInput): Promise<void> {
    const { moduleId } = ownedInput<DeleteModuleInput>(input, {
      moduleId: "value",
    });
    return await this.#exclusive(async (store) => {
      if ((await store.getModule(moduleId)) === null) {
        throw new ModuleNotFoundError(moduleId);
      }
      const [selecting] = (
        await store.listInstallations({ limit: 1, moduleId })
      ).items;
      if (selecting !== undefined) {
        throw new ModuleStoreConflictError(
          `Module ${moduleId} still has Installation ${selecting.installation.id}`
        );
      }
      const retained = await allManifests(store, moduleId);
      await store.commit({
        deleteManifests: retained.map((stored) => stored.contentId),
        deleteModules: [moduleId],
      });
    });
  }

  async listInstallations(
    input: ListInstallationsInput = {}
  ): Promise<Page<Installation>> {
    const { moduleId, ...pageInput } = ownedInput<ListInstallationsInput>(
      input,
      { ...PAGE, moduleId: "value" }
    );
    return await this.#consistent(async (store) => {
      const { listInstallationsPage } = store;
      if (listInstallationsPage !== undefined) {
        const result = await mapPageErrors(() =>
          listInstallationsPage.call(store, {
            ...(pageInput.cursor === undefined
              ? {}
              : { cursor: pageInput.cursor }),
            limit: pageLimit(pageInput.limit, { max: 100 }),
            ...(moduleId === undefined ? {} : { moduleId }),
          })
        );
        return Object.freeze({
          ...result,
          items: Object.freeze(
            result.items.map((stored) => copyInstallation(stored.installation))
          ),
        });
      }
      return page(
        (
          await everything((query) =>
            store.listInstallations(
              moduleId === undefined ? query : { ...query, moduleId }
            )
          )
        )
          .map((stored) => stored.installation)
          .sort(byCodeUnit((installation) => installation.id)),
        pageInput,
        (installation) => installation.id,
        copyInstallation
      );
    });
  }

  async createInstallation(
    input: CreateInstallationInput
  ): Promise<Installation> {
    const owned = ownedInput<CreateInstallationInput>(input, {
      id: "value",
      now: "value",
      version: VERSION,
    });
    const created: StoredInstallation = {
      installation: createDisabledInstallation(owned),
    };
    await this.#assertContent(owned.version);
    return await this.#exclusive(async (store) => {
      await assertModuleVersion(store, owned.version);
      const { id } = created.installation;
      if ((await store.getInstallation(id)) !== null) {
        throw new ModuleStoreConflictError(`Installation ${id} already exists`);
      }
      await store.commit({
        preconditions: { installationGenerations: { [id]: null } },
        putInstallations: [created],
      });
      return copyInstallation(created.installation);
    });
  }

  async startInstallation(
    input: StartInstallationInput
  ): Promise<Installation> {
    const owned = ownedInput<StartInstallationInput>(input, HELD_LEASE);
    return await this.#change(owned, ({ installation }) => {
      const user = owned.by === "user";
      const startable = user
        ? installation.status === "idle" || installation.status === "failed"
        : installation.status === "idle" && installation.enabled;
      if (!startable) {
        throw notFrom(installation, `start (${owned.by})`);
      }
      return {
        ...unowned(installation),
        enabled: true,
        generation: installation.generation + 1,
        holder: owned.holder,
        leaseExpiresAt: owned.leaseExpiresAt,
        startAttempts: user ? 0 : installation.startAttempts,
        status: "starting",
        updatedAt: owned.now,
      };
    });
  }

  async stopInstallation(input: StopInstallationInput): Promise<Installation> {
    const owned = ownedInput<StopInstallationInput>(input, {
      ...HELD_LEASE,
      expectedHolder: "value",
      expectedLeaseExpiresAt: "value",
    });
    return await this.#change(owned, ({ installation }) =>
      stopped(installation, owned)
    );
  }

  async settleInstallation(
    input: SettleInstallationInput
  ): Promise<Installation> {
    const owned = ownedInput<SettleInstallationInput>(input, {
      ...HELD,
      leaseExpiresAt: "value",
      runtimeInstanceId: "value",
      to: "value",
    });
    return await this.#change(owned, ({ installation }) =>
      settled(installation, owned)
    );
  }

  async attachInstallation(
    input: AttachInstallationInput
  ): Promise<Installation> {
    const owned = ownedInput<AttachInstallationInput>(input, {
      ...HELD_LEASE,
      expectedHolder: "value",
      expectedLeaseExpiresAt: "value",
      runtimeInstanceId: "value",
    });
    return await this.#change(owned, ({ installation }) => {
      if (
        installation.status !== "detached" &&
        installation.status !== "active"
      ) {
        throw notFrom(installation, "attach");
      }
      assertObservedOwner(installation, owned);
      return {
        ...installation,
        enabled: true,
        holder: owned.holder,
        leaseExpiresAt: owned.leaseExpiresAt,
        runtimeInstanceId: owned.runtimeInstanceId,
        status: "active",
        updatedAt: owned.now,
      };
    });
  }

  async renewInstallationLease(
    input: RenewInstallationLeaseInput
  ): Promise<Installation> {
    const owned = ownedInput<RenewInstallationLeaseInput>(input, HELD_LEASE);
    return await this.#change(owned, ({ installation }) => {
      const held = heldBy(installation, owned.holder, "renew its lease");
      return {
        ...held,
        leaseExpiresAt: owned.leaseExpiresAt,
        updatedAt: owned.now,
      };
    });
  }

  async setInstallationContainerId(
    input: SetInstallationContainerIdInput
  ): Promise<Installation> {
    const owned = ownedInput<SetInstallationContainerIdInput>(input, {
      ...TRANSITION,
      containerId: "value",
    });
    return await this.#change(owned, ({ installation }) => ({
      ...installation,
      containerId: owned.containerId,
      updatedAt: owned.now,
    }));
  }

  async selectInstallationVersion(
    input: SelectInstallationVersionInput
  ): Promise<Installation> {
    const owned = ownedInput<SelectInstallationVersionInput>(input, {
      ...TRANSITION,
      version: VERSION,
    });
    await this.#assertContent(owned.version);
    return await this.#change(owned, async ({ installation }, store) => {
      await assertModuleVersion(store, owned.version);
      if (installation.moduleId !== owned.version.moduleId) {
        throw new ModuleStoreConflictError(
          `Content ${owned.version.contentId} does not belong to Installation ${installation.id}'s Module`
        );
      }
      if (installation.status !== "idle" && installation.status !== "failed") {
        throw notFrom(installation, "select a version");
      }
      return {
        ...installation,
        contentId: owned.version.contentId,
        generation: installation.generation + 1,
        startAttempts: 0,
        status: "idle",
        updatedAt: owned.now,
      };
    });
  }

  async deleteInstallation(input: DeleteInstallationInput): Promise<void> {
    const owned = ownedInput<DeleteInstallationInput>(input, DELETE_TARGET);
    if (BOUND.has(this)) {
      const { installation } = atGeneration(
        await this.#store.getInstallation(owned.installationId),
        owned.installationId,
        owned.expectedGeneration
      );
      const heldForDelete =
        owned.holder !== undefined &&
        installation.status === "stopping" &&
        installation.holder === owned.holder;
      if (
        installation.status !== "idle" &&
        installation.status !== "failed" &&
        !heldForDelete
      ) {
        throw notFrom(installation, "delete");
      }
      await this.authorization.revoke(
        {
          kind: "principal",
          principal: moduleInstallationPrincipal(owned.installationId),
        },
        "Installation deleted"
      );
      await this.#store.commit({
        deleteInstallations: [owned.installationId],
        preconditions: {
          installationGenerations: {
            [owned.installationId]: owned.expectedGeneration,
          },
        },
      });
      return;
    }
    await this.transaction(async (registry) => {
      await registry.deleteInstallation(owned);
    });
  }

  async getGatewayContext(
    installationId: InstallationId
  ): Promise<ModuleGatewayContext | null> {
    const stored = await this.#store.getInstallation(installationId);
    if (stored === null) {
      return null;
    }
    const activeGrants = await this.authorization.listGrants({
      action: MODULE_CAPABILITY_ACTION,
      principal: moduleInstallationPrincipal(installationId),
      state: "active",
    });
    return Object.freeze({
      grants: installationGrantsFrom(activeGrants),
      installation: copyInstallation(stored.installation),
    });
  }

  async #assertContent(version: SelectedVersion): Promise<void> {
    const resolve = this.#artifactOfContent;
    if (resolve === undefined) {
      return;
    }
    const owner = await resolve(version.contentId);
    if (owner === null) {
      throw new ModuleStoreConflictError(
        `Content ${version.contentId} does not exist`
      );
    }
    if (owner !== version.artifactId) {
      throw new ModuleStoreConflictError(
        `Content ${version.contentId} belongs to Artifact ${owner}, not ${version.artifactId}`
      );
    }
  }

  #change(
    target: Pick<
      InstallationTransitionInput,
      "expectedGeneration" | "installationId"
    >,
    rule: (
      stored: StoredInstallation,
      store: ModuleStore
    ) => InstallationFields | Promise<InstallationFields>
  ): Promise<Installation> {
    return this.#exclusive(async (store) => {
      const stored = atGeneration(
        await store.getInstallation(target.installationId),
        target.installationId,
        target.expectedGeneration
      );
      const installation = copyInstallation(await rule(stored, store));
      await store.commit({
        preconditions: {
          installationLeases: {
            [target.installationId]: {
              generation: target.expectedGeneration,
              holder: stored.installation.holder,
              leaseExpiresAt: stored.installation.leaseExpiresAt,
            },
          },
        },
        putInstallations: [{ ...stored, installation }],
      });
      return installation;
    });
  }

  async #runInTransaction<T>(
    txDurability: ModuleStoreDurability,
    rollsBack: boolean,
    effects: CommitEffects,
    work: (registry: Modules, effects: CommitEffects) => Promise<T>
  ): Promise<T> {
    const authStore = this.#authorizationStore;
    const authTransaction = authStore?.transaction?.bind(authStore);
    if (
      this.#store.openAuthorizationStore === undefined &&
      authTransaction !== undefined
    ) {
      if (authStore instanceof MemoryAuthorizationStore) {
        // MemoryAuthorizationStore commits infallibly, so keeping it outer rolls auth back if the module store fails at commit.
        return await authTransaction((txAuthStore) =>
          this.#exclusive((store) =>
            work(
              Modules.#boundTo(
                store,
                txDurability,
                this.#artifactOfContent,
                this.authorization.within(txAuthStore, effects)
              ),
              effects
            )
          )
        );
      }
      if (this.#store instanceof MemoryModuleStore) {
        // MemoryModuleStore commits infallibly, so keeping it outer rolls module state back if the auth store fails at commit.
        return await this.#exclusive((store) =>
          authTransaction((txAuthStore) =>
            work(
              Modules.#boundTo(
                store,
                txDurability,
                this.#artifactOfContent,
                this.authorization.within(txAuthStore, effects)
              ),
              effects
            )
          )
        );
      }
      if (rollsBack) {
        throw new TypeError(
          "Modules.transaction() requires store.openAuthorizationStore to guarantee atomic rollback across separate transactional stores."
        );
      }
    }
    return await this.#exclusive(async (store) => {
      if (store.openAuthorizationStore !== undefined) {
        const txAuth = this.authorization.within(
          store.openAuthorizationStore(),
          effects
        );
        return await work(
          Modules.#boundTo(
            store,
            txDurability,
            this.#artifactOfContent,
            txAuth
          ),
          effects
        );
      }
      if (rollsBack) {
        throw new TypeError(
          "Modules.transaction() requires an authorizationStore (or store.openAuthorizationStore) to guarantee atomic rollback."
        );
      }
      return await work(
        Modules.#boundTo(
          store,
          txDurability,
          this.#artifactOfContent,
          this.authorization
        ),
        effects
      );
    });
  }

  #exclusive<T>(work: (store: ModuleStore) => Promise<T>): Promise<T> {
    const store = this.#store;
    if (store.transaction === undefined) {
      return this.#turns.run(() => work(store));
    }
    return store.transaction(work);
  }

  #consistent<T>(work: (store: ModuleStore) => Promise<T>): Promise<T> {
    const store = this.#store;
    return store.transaction === undefined
      ? work(store)
      : store.transaction(work);
  }
}

interface Registration {
  readonly module: Module;
  readonly write?: ModuleStoreWrite;
}

async function registrationOf(
  store: ModuleStore,
  module: Module
): Promise<Registration> {
  const existing = await store.getModule(module.id);
  if (existing !== null) {
    if (existing.artifactId !== module.artifactId) {
      throw new ModuleStoreConflictError(
        `Module ${module.id} already belongs to another Artifact`
      );
    }
    return { module: existing };
  }
  const [owner] = (
    await store.listModules({ artifactId: module.artifactId, limit: 1 })
  ).items;
  if (owner !== undefined) {
    throw new ModuleStoreConflictError(
      `Artifact ${module.artifactId} already belongs to Module ${owner.id}`
    );
  }
  return { module, write: { putModules: [module] } };
}

async function assertModuleVersion(
  store: ModuleStore,
  version: SelectedVersion
): Promise<void> {
  const module = await store.getModule(version.moduleId);
  if (module?.artifactId !== version.artifactId) {
    throw new ModuleStoreConflictError(
      `Content ${version.contentId} does not belong to a registered Module`
    );
  }
}

function atGeneration(
  stored: StoredInstallation | null,
  installationId: InstallationId,
  expectedGeneration: number
): StoredInstallation {
  if (stored === null) {
    throw new ModuleStoreNotFoundError(installationId);
  }
  const { generation } = stored.installation;
  if (generation !== expectedGeneration) {
    throw new ModuleStoreConflictError(
      `Installation ${installationId} generation is ${generation}, not ${expectedGeneration}`
    );
  }
  return stored;
}

const HELD = { ...TRANSITION, holder: "value" } as const;
const DELETE_TARGET = { ...TARGET, holder: "value" } as const;
const HELD_LEASE = { ...HELD, by: "value", leaseExpiresAt: "value" } as const;

function notFrom(
  installation: Installation,
  command: string
): ModuleStoreConflictError {
  return new ModuleStoreConflictError(
    `Installation ${installation.id} is ${installation.status} and cannot ${command}`
  );
}

function unowned(installation: InstallationFields): InstallationFields {
  return {
    ...installation,
    holder: null,
    leaseExpiresAt: null,
    runtimeInstanceId: null,
  };
}

function heldBy(
  installation: Installation,
  holder: string,
  command: string
): InstallationIn<"starting" | "active" | "stopping"> {
  if (
    (installation.status !== "starting" &&
      installation.status !== "active" &&
      installation.status !== "stopping") ||
    installation.holder !== holder
  ) {
    throw new ModuleStoreConflictError(
      `Installation ${installation.id} is ${installation.status} under ${String(installation.holder)}, so ${holder} cannot ${command}`
    );
  }
  return installation;
}

function assertObservedOwner(
  installation: Installation,
  observed: {
    readonly expectedHolder?: string | null;
    readonly expectedLeaseExpiresAt?: Timestamp | null;
  }
): void {
  if (
    (observed.expectedHolder !== undefined &&
      installation.holder !== observed.expectedHolder) ||
    (observed.expectedLeaseExpiresAt !== undefined &&
      installation.leaseExpiresAt !== observed.expectedLeaseExpiresAt)
  ) {
    throw new ModuleStoreConflictError(
      `Installation ${installation.id} ownership changed since it was observed`
    );
  }
}

function stopped(
  installation: Installation,
  input: StopInstallationInput
): InstallationFields {
  const base = { ...installation, updatedAt: input.now };
  if (input.by === "user") {
    if (installation.status === "idle" || installation.status === "failed") {
      return {
        ...unowned(base),
        enabled: false,
        generation: installation.generation + 1,
        status: "idle",
      };
    }
    if (installation.status === "stopping") {
      return {
        ...installation,
        enabled: false,
        generation: installation.generation + 1,
        updatedAt: input.now,
      };
    }
    return {
      ...base,
      enabled: false,
      generation: installation.generation + 1,
      holder: input.holder,
      leaseExpiresAt: input.leaseExpiresAt,
      status: "stopping",
    };
  }
  const claim = {
    ...base,
    generation: installation.generation + 1,
    holder: input.holder,
    leaseExpiresAt: input.leaseExpiresAt,
    status: "stopping" as const,
  };
  if (input.by === "takeover") {
    if (
      installation.status !== "starting" &&
      installation.status !== "active" &&
      installation.status !== "stopping"
    ) {
      throw notFrom(installation, "be taken over");
    }
    assertObservedOwner(installation, input);
    return {
      ...claim,
      startAttempts:
        installation.startAttempts +
        (installation.status === "starting" ? 1 : 0),
    };
  }
  if (input.by === "release" && installation.status === "detached") {
    return claim;
  }
  const held = heldBy(installation, input.holder, input.by);
  if (held.status === "stopping") {
    throw notFrom(installation, input.by);
  }
  return {
    ...claim,
    startAttempts: held.startAttempts + (input.by === "failure" ? 1 : 0),
  };
}

function settled(
  installation: Installation,
  input: SettleInstallationInput
): InstallationFields {
  const held = heldBy(installation, input.holder, `settle ${input.to}`);
  if (input.to === "active") {
    if (held.status !== "starting") {
      throw notFrom(installation, "settle active");
    }
    return {
      ...held,
      leaseExpiresAt: input.leaseExpiresAt,
      runtimeInstanceId: input.runtimeInstanceId,
      status: "active",
      updatedAt: input.now,
    };
  }
  if (input.to === "detached") {
    if (held.status !== "active") {
      throw notFrom(installation, "settle detached");
    }
    return {
      ...held,
      holder: null,
      leaseExpiresAt: null,
      status: "detached",
      updatedAt: input.now,
    };
  }
  if (held.status !== "stopping") {
    throw notFrom(installation, "settle stopped");
  }
  const exhausted = held.enabled && held.startAttempts >= MAX_START_ATTEMPTS;
  return {
    ...unowned(held),
    status: exhausted ? "failed" : "idle",
    updatedAt: input.now,
  };
}
