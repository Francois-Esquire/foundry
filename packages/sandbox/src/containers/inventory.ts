import {
  isProviderFailure,
  ProviderReleaseError,
  SandboxError,
} from "../errors";
import { assertNotAborted } from "../sandbox-adapter";
import type { ContainerStore } from "../store/index";
import type { ContainerRow } from "../store/schema";
import type { ContainerSweep, CreateContainersOptions } from "./contracts";
import {
  ACTIVE_CONTAINER_RESOURCE_STATUSES,
  CONTAINER_ID_LABEL,
  CONTAINER_STORE_LABEL,
  defaultRemovalHint,
  INVENTORY_PAGE_LIMIT,
  MAX_INVENTORY_PAGES,
} from "./defaults";
import type { Driver, DriverResourceSummary } from "./driver";
import type { AttachedContainer } from "./facets";

interface ResourceMeta {
  readonly labels: Readonly<Record<string, string>>;
  readonly name: string;
}

interface Attached {
  readonly labels: Readonly<Record<string, string>>;
  readonly nativeId: string;
  readonly vm: AttachedContainer;
}

interface Clearance {
  readonly cause?: unknown;
  readonly conflicts: readonly string[];
  readonly stuck: readonly DriverResourceSummary[];
  readonly unjudged: boolean;
}

type RecordedByAnother = (name: string, except?: string) => Promise<boolean>;

export function createInventory(options: {
  readonly clock: () => number;
  readonly driver: Driver;
  readonly holder: string;
  readonly markStopped: (row: ContainerRow) => Promise<void>;
  readonly report: CreateContainersOptions["report"];
  readonly selection: Readonly<Record<string, string>>;
  readonly serialized: <T>(
    work: (view: ContainerStore) => Promise<T>
  ) => Promise<T>;
  readonly store: ContainerStore;
  readonly whenIdle: (
    id: string,
    work: () => Promise<void>,
    nativeId?: string
  ) => Promise<void>;
}) {
  const { driver, selection, store } = options;
  const abandoned = new Map<string, string>();
  const hint = (name: string): string =>
    driver.manualRemovalHint?.(name) ?? defaultRemovalHint(name);

  const retryByName = (name: string, rowId: string): void => {
    abandoned.set(name, rowId);
  };

  const report = (line: string): void => {
    try {
      (
        options.report ??
        ((text: string) => {
          console.error(`foundry: ${text}`);
        })
      )(line);
    } catch {
      // biome-ignore lint/complexity/noUselessReturn: End best-effort reporting on failure.
      return;
    }
  };

  const abandon = (
    resource: ResourceMeta,
    rowId: string,
    own: string
  ): void => {
    if (isRowsResource(resource, rowId, own)) {
      abandoned.set(resource.name, rowId);
    } else {
      report(
        `container ${rowId}: resource ${resource.name} could not be removed and is not provably owned by this store; ${hint(resource.name)}`
      );
    }
  };

  const discardBooted = async (
    resource: ResourceMeta,
    rowId: string,
    own: string,
    vm: AttachedContainer
  ): Promise<void> => {
    if (!isRowsResource(resource, rowId, own)) {
      report(
        `container ${rowId}: booted resource ${resource.name} is not provably owned by this store; ${hint(resource.name)}`
      );
      return;
    }
    try {
      await vm.remove();
    } catch {
      abandon(resource, rowId, own);
    }
  };

  const removeSuperseded = async (
    name: string,
    rowId: string
  ): Promise<void> => {
    if (driver.listResources === undefined) {
      let foreign: boolean;
      try {
        foreign = await isForeignReference(rowId, name);
      } catch (error: unknown) {
        retryByName(name, rowId);
        report(
          `container ${rowId}: previous resource ${name} could not be checked (${String(error)}); kept to retry`
        );
        return;
      }
      if (foreign) {
        report(
          `container ${rowId}: previous resource ${name} is owned by another record; left alone`
        );
        return;
      }
      try {
        await driver.stopResource(name).catch(() => undefined);
        await driver.removeResource(name);
      } catch {
        retryByName(name, rowId);
      }
      return;
    }
    let resource: DriverResourceSummary | undefined;
    let own: string;
    try {
      own = await store.identity();
      resource = (await enumerate(driver, selection, undefined)).find(
        (each) => each.name === name
      );
    } catch (error: unknown) {
      retryByName(name, rowId);
      report(
        `container ${rowId}: previous resource ${name} could not be checked (${String(error)}); kept to retry`
      );
      return;
    }
    if (resource === undefined) {
      return;
    }
    if (!isRowsResource(resource, rowId, own)) {
      report(
        `container ${rowId}: previous resource ${name} is not provably owned by this store; ${hint(name)}`
      );
      return;
    }
    try {
      await dispose(driver, resource);
    } catch {
      abandon(resource, rowId, own);
    }
  };

  const claimForReclaim = async (
    view: ContainerStore,
    rowId: string,
    name: string
  ): Promise<
    | { readonly kind: "claimed"; readonly row: ContainerRow }
    | { readonly kind: "foreign" }
    | { readonly kind: "unreferenced" }
  > => {
    const rows = await view.list();
    if (rows.some((row) => row.nativeId === name && row.id !== rowId)) {
      return { kind: "foreign" };
    }
    const current = rows.find((row) => row.id === rowId);
    if (current === undefined || current.nativeId !== name) {
      return { kind: "unreferenced" };
    }
    if (current.holder !== options.holder) {
      return { kind: "foreign" };
    }
    if (RECLAIMABLE_STATUSES.has(current.status)) {
      const claimed: ContainerRow = Object.freeze({
        ...current,
        holder: options.holder,
        status: "removing",
        updatedAt: options.clock(),
      });
      await view.commit({ putContainers: [claimed] });
      return { kind: "claimed", row: claimed };
    }
    return current.status === "removing"
      ? { kind: "claimed", row: current }
      : { kind: "unreferenced" };
  };

  const reclaimCandidate = async (
    rowId: string,
    name: string,
    disposeResource: () => Promise<void>,
    signal: AbortSignal | undefined
  ): Promise<"passedOver" | "removed" | "skipped"> => {
    let outcome: "passedOver" | "removed" | "skipped" = "skipped";
    await options.whenIdle(
      rowId,
      async () => {
        assertNotAborted(signal, "container sweep was cancelled");
        if (abandoned.get(name) !== rowId) {
          return;
        }
        const claim = await options.serialized((view) =>
          claimForReclaim(view, rowId, name)
        );
        if (claim.kind === "foreign") {
          outcome = "passedOver";
          return;
        }
        await disposeResource();
        if (claim.kind === "claimed") {
          await options.markStopped(claim.row);
        }
        outcome = "removed";
      },
      name
    );
    return outcome;
  };

  const settleAbsent = (
    rowId: string,
    name: string,
    signal: AbortSignal | undefined
  ): Promise<void> =>
    options.whenIdle(
      rowId,
      async () => {
        assertNotAborted(signal, "container sweep was cancelled");
        if (abandoned.get(name) !== rowId) {
          return;
        }
        const current = await store.get(rowId);
        if (
          current !== null &&
          current.nativeId === name &&
          current.holder === options.holder &&
          current.status === "removing"
        ) {
          await options.markStopped(current);
        }
      },
      name
    );

  const applyReclaimOutcome = (
    name: string,
    outcome: "passedOver" | "removed" | "skipped",
    removed: string[],
    passedOver: string[]
  ): void => {
    if (outcome === "removed") {
      removed.push(name);
      abandoned.delete(name);
    } else if (outcome === "passedOver") {
      passedOver.push(name);
      abandoned.delete(name);
    }
  };

  const reclaimDirect = async (
    candidates: readonly [string, string][],
    signal: AbortSignal | undefined
  ): Promise<{
    readonly passedOver: string[];
    readonly removed: string[];
    readonly resources: readonly DriverResourceSummary[];
  }> => {
    const passedOver: string[] = [];
    const removed: string[] = [];
    let failure: { readonly error: unknown } | undefined;
    for (const [name, rowId] of candidates) {
      assertNotAborted(signal, "container sweep was cancelled");
      if (abandoned.get(name) !== rowId) {
        continue;
      }
      try {
        const outcome = isForeignNativeName(rowId, name)
          ? "passedOver"
          : await reclaimCandidate(
              rowId,
              name,
              async () => {
                await driver.stopResource(name).catch(() => undefined);
                await driver.removeResource(name);
              },
              signal
            );
        applyReclaimOutcome(name, outcome, removed, passedOver);
      } catch (error: unknown) {
        rethrowIfCancelled(error);
        failure ??= { error };
      }
    }
    if (failure !== undefined) {
      throw new SandboxError(
        "provider_failed",
        `could not remove ${candidates
          .filter(([name]) => abandoned.has(name))
          .map(([name]) => name)
          .join(", ")}`,
        { cause: failure.error }
      );
    }
    return { passedOver, removed, resources: [] };
  };

  const reclaim = async (
    signal: AbortSignal | undefined,
    own: string
  ): Promise<{
    readonly passedOver: string[];
    readonly removed: string[];
    readonly resources: readonly DriverResourceSummary[];
  }> => {
    const candidates = [...abandoned];
    if (driver.listResources === undefined) {
      return reclaimDirect(candidates, signal);
    }
    const passedOver: string[] = [];
    const resources = await enumerate(driver, selection, signal);
    const listed = new Map(
      resources.map((resource) => [resource.name, resource])
    );
    const removed: string[] = [];
    let failure: { readonly error: unknown } | undefined;
    for (const [name, rowId] of candidates) {
      assertNotAborted(signal, "container sweep was cancelled");
      if (abandoned.get(name) !== rowId) {
        continue;
      }
      const resource = listed.get(name);
      try {
        if (resource === undefined) {
          await settleAbsent(rowId, name, signal);
          abandoned.delete(name);
          continue;
        }
        const outcome = isRowsResource(resource, rowId, own)
          ? await reclaimCandidate(
              rowId,
              name,
              () => dispose(driver, resource),
              signal
            )
          : "passedOver";
        applyReclaimOutcome(name, outcome, removed, passedOver);
      } catch (error: unknown) {
        rethrowIfCancelled(error);
        failure ??= { error };
      }
    }
    if (failure !== undefined) {
      throw new SandboxError(
        "provider_failed",
        `could not remove ${candidates
          .filter(([name]) => abandoned.has(name))
          .map(([name]) => name)
          .join(", ")}`,
        { cause: failure.error }
      );
    }
    return { passedOver, removed, resources };
  };

  const removeAttached = async (
    rowId: string,
    attached: Attached,
    action: "close" | "restart"
  ): Promise<void> => {
    const resource = { labels: attached.labels, name: attached.nativeId };
    const own = await store.identity();
    if (!isRowsResource(resource, rowId, own)) {
      const message = `container ${rowId}: resource ${resource.name} is not provably owned by this store, so ${action} left it; ${hint(resource.name)}`;
      if (action === "close") {
        throw new SandboxError("invalid_contract", message);
      }
      report(message);
      return;
    }
    try {
      await attached.vm.remove();
    } catch (error: unknown) {
      if (!(error instanceof SandboxError) || isProviderFailure(error)) {
        abandon(resource, rowId, own);
      }
      if (action === "close") {
        ProviderReleaseError.rethrow(error);
      }
      throw error;
    }
  };

  const clearRowDirect = async (row: ContainerRow): Promise<Clearance> => {
    if (row.nativeId === undefined) {
      return { conflicts: [], stuck: [], unjudged: false };
    }
    let foreign: boolean;
    try {
      foreign = await isForeignReference(row.id, row.nativeId);
    } catch (cause) {
      return { cause, conflicts: [], stuck: [], unjudged: true };
    }
    if (foreign) {
      return { conflicts: [row.nativeId], stuck: [], unjudged: false };
    }
    try {
      const status =
        driver.inspect === undefined
          ? "running"
          : await driver.inspect(row.nativeId);
      if (status === undefined) {
        return { conflicts: [], stuck: [], unjudged: false };
      }
      if (ACTIVE_CONTAINER_RESOURCE_STATUSES.has(status)) {
        await driver.stopResource(row.nativeId);
      }
      await driver.removeResource(row.nativeId);
      abandoned.delete(row.nativeId);
      return { conflicts: [], stuck: [], unjudged: false };
    } catch (error) {
      throwIfProviderRefused(error);
      return {
        cause: error,
        conflicts: [],
        stuck: [{ labels: {}, name: row.nativeId, status: "running" }],
        unjudged: false,
      };
    }
  };

  const clearRow = async (row: ContainerRow): Promise<Clearance> => {
    if (driver.listResources === undefined) {
      return clearRowDirect(row);
    }
    const conflicts: string[] = [];
    const stuck: DriverResourceSummary[] = [];
    let resources: readonly DriverResourceSummary[];
    try {
      resources = await enumerate(driver, selection, undefined);
    } catch (error) {
      throwIfProviderRefused(error);
      return { cause: error, conflicts, stuck, unjudged: true };
    }
    let failure: { cause: unknown } | undefined;
    for (const resource of resources) {
      if (!matchesRow(row, resource)) {
        continue;
      }
      const others = await anotherOwns(row, resource);
      if (others === undefined) {
        return { conflicts, stuck, unjudged: true };
      }
      if (others) {
        conflicts.push(resource.name);
        continue;
      }
      const issue = await disposeListed(resource);
      if (issue === undefined) {
        abandoned.delete(resource.name);
      } else {
        failure ??= issue;
        stuck.push(resource);
      }
    }
    return { ...failure, conflicts, stuck, unjudged: false };
  };

  const anotherOwns = async (
    row: ContainerRow,
    resource: ResourceMeta
  ): Promise<boolean | undefined> => {
    try {
      const ownStore = await store.identity();
      return (
        !isRowsResource(resource, row.id, ownStore) ||
        (await recordedByAnother(resource.name, row.id))
      );
    } catch {
      return undefined;
    }
  };

  const recordedByAnother: RecordedByAnother = async (name, except) =>
    (await store.list()).some(
      (row) => row.nativeId === name && row.id !== except
    );

  const isForeignReference = async (
    rowId: string,
    name: string,
    recorded: RecordedByAnother = recordedByAnother
  ): Promise<boolean> =>
    isForeignNativeName(rowId, name) || (await recorded(name, rowId));

  const disposeListed = async (
    resource: DriverResourceSummary
  ): Promise<{ cause: unknown } | undefined> => {
    try {
      await dispose(driver, resource);
    } catch (error) {
      throwIfProviderRefused(error);
      const listed = await enumerate(driver, selection, undefined).catch(
        () => undefined
      );
      if (
        listed === undefined ||
        listed.some((each) => each.name === resource.name)
      ) {
        return { cause: error };
      }
    }
  };

  const retryStuck = async (
    stuck: readonly DriverResourceSummary[],
    rowId: string
  ): Promise<void> => {
    if (driver.listResources === undefined) {
      for (const resource of stuck) {
        retryByName(resource.name, rowId);
      }
      return;
    }
    const own = await store.identity();
    for (const resource of stuck) {
      abandon(resource, rowId, own);
    }
  };

  const retryAtShutdown = async (): Promise<void> => {
    if (abandoned.size === 0) {
      return;
    }
    const { passedOver } = await reclaim(undefined, await store.identity());
    for (const name of passedOver) {
      report(
        `resource ${name} kept to retry is not provably owned by this store now, so shutdown left it; ${hint(name)}`
      );
    }
  };

  const sweep = async (signal?: AbortSignal): Promise<ContainerSweep> => {
    const own = await store.identity();
    const {
      passedOver,
      removed: swept,
      resources,
    } = await reclaim(signal, own);
    for (const resource of resources) {
      assertNotAborted(signal, "container sweep was cancelled");
      if (swept.includes(resource.name) || passedOver.includes(resource.name)) {
        continue;
      }
      const id = resource.labels[CONTAINER_ID_LABEL];
      if (id === undefined || !isRowsResource(resource, id, own)) {
        passedOver.push(resource.name);
        continue;
      }
      if (
        (await store.get(id)) !== null ||
        (await recordedByAnother(resource.name))
      ) {
        continue;
      }
      await dispose(driver, resource);
      swept.push(resource.name);
    }
    return sweepResult(swept, passedOver);
  };

  return {
    claimed(name: string, id: string) {
      if (abandoned.get(name) === id) {
        abandoned.delete(name);
      }
    },
    clearRow,
    discardBooted,
    hint,
    isForeignReference,
    removeAttached,
    removeSuperseded,
    report,
    retryAtShutdown,
    retryByName,
    retryStuck,
    sweep,
  };
}

function rethrowIfCancelled(error: unknown): void {
  if (error instanceof SandboxError && error.code === "cancelled") {
    throw error;
  }
}

function throwIfProviderRefused(error: unknown): void {
  if (
    error instanceof SandboxError &&
    error.code !== "not_found" &&
    !isProviderFailure(error)
  ) {
    throw error;
  }
}

function ownsNativeName(rowId: string, name: string): boolean {
  return (
    name.startsWith(`${rowId}-`) &&
    GENERATION.test(name.slice(rowId.length + 1))
  );
}

export function isForeignNativeName(rowId: string, name: string): boolean {
  return NATIVE_NAME_PATTERN.test(name) && !ownsNativeName(rowId, name);
}

export function nextNativeName(
  row: Pick<ContainerRow, "id" | "nativeId">
): string {
  const prefix = `${row.id}-`;
  const previous =
    row.nativeId?.startsWith(prefix) === true
      ? Number.parseInt(row.nativeId.slice(prefix.length), 10)
      : 0;
  const generation = (Number.isNaN(previous) ? 0 : previous) + 1;
  return `${row.id}-${String(generation)}`;
}

const RECLAIMABLE_STATUSES: ReadonlySet<ContainerRow["status"]> = new Set([
  "paused",
  "restarting",
  "running",
]);

const GENERATION = /^\d+$/;
const NATIVE_NAME_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-\d+$/i;

function sweepResult(
  swept: readonly string[],
  passedOver: readonly string[]
): ContainerSweep {
  const result = [...swept];
  Object.defineProperty(result, "passedOver", {
    enumerable: false,
    value: Object.freeze([...passedOver]),
  });
  return Object.freeze(result) as unknown as ContainerSweep;
}

function matchesRow(
  row: ContainerRow,
  resource: DriverResourceSummary
): boolean {
  return (
    resource.labels[CONTAINER_ID_LABEL] === row.id ||
    resource.name === row.nativeId ||
    ownsNativeName(row.id, resource.name)
  );
}

function isRowsResource(
  resource: ResourceMeta,
  rowId: string,
  storeIdentity: string
): boolean {
  const belongsToOtherRow =
    NATIVE_NAME_PATTERN.test(resource.name) &&
    !ownsNativeName(rowId, resource.name);
  return (
    !belongsToOtherRow &&
    resource.labels[CONTAINER_STORE_LABEL] === storeIdentity &&
    resource.labels[CONTAINER_ID_LABEL] === rowId
  );
}

async function dispose(
  driver: Driver,
  resource: DriverResourceSummary
): Promise<void> {
  if (ACTIVE_CONTAINER_RESOURCE_STATUSES.has(resource.status)) {
    await driver.stopResource(resource.name);
  }
  await driver.removeResource(resource.name);
}

async function enumerate(
  driver: Driver,
  labels: Readonly<Record<string, string>>,
  signal: AbortSignal | undefined
): Promise<readonly DriverResourceSummary[]> {
  if (driver.listResources === undefined) {
    return [];
  }
  const resources: DriverResourceSummary[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_INVENTORY_PAGES; page += 1) {
    assertNotAborted(signal, "container sweep was cancelled");
    const result = await driver.listResources({
      labels,
      limit: INVENTORY_PAGE_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    });
    resources.push(...result.resources);
    if (result.nextCursor === undefined) {
      return resources;
    }
    cursor = result.nextCursor;
  }
  throw new SandboxError(
    "provider_failed",
    "container inventory did not terminate"
  );
}
