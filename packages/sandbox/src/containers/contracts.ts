import type { Storage, StorageObserver } from "@foundry/core/storage";
import type { EventSource } from "@foundry/events/binding";
import type { Clock } from "@foundry/lib/time";
import type {
  Sandbox,
  SandboxFilesystemFacet,
  SandboxPortsFacet,
  SandboxProcessesFacet,
  SandboxServicesFacet,
  SandboxShellFacet,
  SandboxVolumesFacet,
} from "../sandbox";
import type { ContainerStore } from "../store/index";
import type {
  ContainerRow,
  ContainerRowStatus,
  SandboxEvent,
} from "../store/schema";
import type {
  ContainerDefaults,
  ContainerMount,
  Driver,
  DriverCapabilities,
} from "./driver";
import type { ContainerSpecInput } from "./spec";

export interface ContainerFacets extends Sandbox {
  readonly env: Readonly<Record<string, string>>;
  readonly files: SandboxFilesystemFacet &
    Partial<Storage> &
    Partial<StorageObserver>;
  readonly ports?: SandboxPortsFacet;
  readonly processes?: SandboxProcessesFacet;
  readonly services?: SandboxServicesFacet;
  readonly shell?: SandboxShellFacet;
  readonly storage?: Storage;
  readonly volumes?: SandboxVolumesFacet;
}

export interface ContainerQuery {
  readonly holder?: string;
  readonly status?: ContainerRowStatus | readonly ContainerRowStatus[];
}

export interface CreateContainersOptions {
  readonly clock?: Clock;
  readonly defaults?: ContainerDefaults;
  readonly driver: Driver;
  readonly fetch?: typeof globalThis.fetch;
  readonly holder?: string;
  readonly instanceLabel: string;
  readonly mountTargetRoot?: string;
  readonly report?: (line: string) => void;
  readonly store?: ContainerStore;
}

export interface Containers extends EventSource<SandboxEvent> {
  readonly capabilities: DriverCapabilities;
  delete(id: string): Promise<void>;
  get(id: string): Promise<ContainerRow | null>;
  list(query?: ContainerQuery): Promise<readonly ContainerRow[]>;
  open(id: string, signal?: AbortSignal): Promise<Container>;
  pause(id: string): Promise<void>;
  recover(
    left: (row: ContainerRow) => boolean | Promise<boolean>,
    signal?: AbortSignal
  ): Promise<ContainerRecovery>;
  restart(
    id: string,
    spec?: ContainerSpecInput,
    signal?: AbortSignal
  ): Promise<void>;
  resume(id: string, signal?: AbortSignal): Promise<Container>;
  shutdown(): Promise<void>;
  start(spec: ContainerSpecInput, signal?: AbortSignal): Promise<Container>;
  stop(id: string): Promise<void>;
  sweep(signal?: AbortSignal): Promise<ContainerSweep>;
  validateMounts?(mounts: readonly ContainerMount[]): Promise<void>;
}

export type ContainerSweep = readonly string[] & {
  readonly passedOver: readonly string[];
};

export interface ContainerRecovery {
  readonly conflicts: readonly string[];
  readonly kept: readonly string[];
  readonly passedOver: readonly string[];
  readonly removed: readonly string[];
  readonly swept: readonly string[];
}

export interface Container extends ContainerFacets {
  close(): Promise<void>;
  readonly id: string;
  readonly row: ContainerRow;
}
