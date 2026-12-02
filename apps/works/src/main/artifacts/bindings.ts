import { randomBytes } from "node:crypto";
import type { ArtifactId, ContentId } from "@foundry/artifacts";
import type { InstallationId, RuntimeInstanceId } from "@foundry/modules";
import type { ModulePrincipal } from "@foundry/modules/gateway";
import type { ArtifactBinding, ArtifactBindingResolver } from "./gateway/host";

const UNCLAIMED_BINDING_TTL_MS = 30 * 60 * 1000;
const CLAIMED_BINDING_IDLE_TTL_MS = 24 * 60 * 60 * 1000;

interface BindingRuntimeOwner {
  readonly generation: number;
  readonly runtimeInstanceId: RuntimeInstanceId;
}

export interface OpenEditorBindingInput {
  readonly artifactId: ArtifactId;
  readonly contentId: ContentId;
  readonly entry: string;
  readonly installationId: InstallationId;
  readonly mode: "read" | "write";
  readonly release: ContentId;
}

export interface OpenRuntimeBindingInput {
  readonly artifactId: ArtifactId;
  readonly contentId: ContentId;
  readonly entry: string;
  readonly mode: "write";
}

export interface EditorBindingsOptions {
  readonly claimedIdleTtlMs?: number;
  readonly now?: () => number;
  readonly unclaimedTtlMs?: number;
}

interface StoredBinding {
  readonly artifactId: ArtifactId;
  contentId: ContentId;
  readonly controller: AbortController;
  readonly entry: string;
  readonly id: string;
  readonly installationId: InstallationId;
  lastUsedAt: number;
  readonly mode: "read" | "write";
  readonly openedAt: number;
  readonly release: ContentId;
  runtime: BindingRuntimeOwner | null;
  runtimeKey: string | null;
}

function runtimeOf(principal: ModulePrincipal): BindingRuntimeOwner {
  return {
    generation: principal.generation,
    runtimeInstanceId: principal.runtimeInstanceId,
  };
}

function runtimeBindingKey(
  principal: ModulePrincipal,
  input: OpenRuntimeBindingInput
): string {
  return [
    principal.installationId,
    principal.contentId,
    principal.runtimeInstanceId,
    String(principal.generation),
    input.artifactId,
    input.contentId,
    input.entry,
    input.mode,
  ].join("\u0000");
}

function mintToken(): string {
  return randomBytes(32).toString("base64url");
}

export class EditorBindings implements ArtifactBindingResolver {
  readonly #byRuntimeKey = new Map<string, string>();
  readonly #claimed = new Map<string, StoredBinding>();
  readonly #claimedIdleTtlMs: number;
  readonly #now: () => number;
  readonly #unclaimed = new Map<string, StoredBinding>();
  readonly #unclaimedTtlMs: number;

  constructor(options: EditorBindingsOptions = {}) {
    this.#claimedIdleTtlMs =
      options.claimedIdleTtlMs ?? CLAIMED_BINDING_IDLE_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
    this.#unclaimedTtlMs = options.unclaimedTtlMs ?? UNCLAIMED_BINDING_TTL_MS;
  }

  open(
    input: OpenRuntimeBindingInput,
    principal: ModulePrincipal
  ): ArtifactBinding {
    this.#expire();
    const key = runtimeBindingKey(principal, input);
    const existingId = this.#byRuntimeKey.get(key);
    if (existingId !== undefined) {
      const existing = this.#claimed.get(existingId);
      if (
        existing !== undefined &&
        existing.contentId === input.contentId &&
        !existing.controller.signal.aborted
      ) {
        this.#touchClaimed(existing);
        return this.#snapshot(existing);
      }
      this.#byRuntimeKey.delete(key);
    }
    const now = this.#now();
    const stored: StoredBinding = {
      artifactId: input.artifactId,
      contentId: input.contentId,
      controller: new AbortController(),
      entry: input.entry,
      id: mintToken(),
      installationId: principal.installationId,
      lastUsedAt: now,
      mode: input.mode,
      openedAt: now,
      release: principal.contentId,
      runtime: runtimeOf(principal),
      runtimeKey: key,
    };
    this.#claimed.set(stored.id, stored);
    this.#byRuntimeKey.set(key, stored.id);
    return this.#snapshot(stored);
  }

  openEditor(input: OpenEditorBindingInput): ArtifactBinding {
    this.#expire();
    const now = this.#now();
    const stored: StoredBinding = {
      artifactId: input.artifactId,
      contentId: input.contentId,
      controller: new AbortController(),
      entry: input.entry,
      id: mintToken(),
      installationId: input.installationId,
      lastUsedAt: now,
      mode: input.mode,
      openedAt: now,
      release: input.release,
      runtime: null,
      runtimeKey: null,
    };
    this.#unclaimed.set(stored.id, stored);
    return this.#snapshot(stored);
  }

  resolve(principal: ModulePrincipal, id: string): ArtifactBinding | null {
    this.#expire();
    const stored = this.#match(principal, id);
    if (stored === null) {
      return null;
    }
    this.#claimOrTouch(stored, principal);
    return this.#snapshot(stored);
  }

  refresh(
    principal: ModulePrincipal,
    id: string,
    contentId: ContentId
  ): ArtifactBinding | null {
    this.#expire();
    const stored = this.#match(principal, id);
    if (stored === null) {
      return null;
    }
    this.#claimOrTouch(stored, principal);
    if (stored.contentId !== contentId) {
      this.#detachRuntimeKey(stored);
      stored.contentId = contentId;
    }
    return this.#snapshot(stored);
  }

  invalidate(installationId: InstallationId): void {
    for (const stored of this.#unclaimed.values()) {
      if (stored.installationId === installationId) {
        this.#deleteStored(stored);
      }
    }
    for (const stored of this.#claimed.values()) {
      if (stored.installationId === installationId) {
        this.#deleteStored(stored);
      }
    }
  }

  stopped(installationId: InstallationId): void {
    for (const stored of this.#claimed.values()) {
      if (stored.installationId === installationId) {
        this.#deleteStored(stored);
      }
    }
  }

  close(): void {
    for (const stored of this.#unclaimed.values()) {
      this.#deleteStored(stored);
    }
    for (const stored of this.#claimed.values()) {
      this.#deleteStored(stored);
    }
    this.#byRuntimeKey.clear();
  }

  #match(principal: ModulePrincipal, id: string): StoredBinding | null {
    const stored = this.#claimed.get(id) ?? this.#unclaimed.get(id);
    if (
      stored === undefined ||
      stored.controller.signal.aborted ||
      stored.installationId !== principal.installationId ||
      stored.release !== principal.contentId
    ) {
      return null;
    }
    if (
      stored.runtime !== null &&
      (stored.runtime.runtimeInstanceId !== principal.runtimeInstanceId ||
        stored.runtime.generation !== principal.generation)
    ) {
      return null;
    }
    return stored;
  }

  #claimOrTouch(stored: StoredBinding, principal: ModulePrincipal): void {
    if (stored.runtime === null) {
      stored.runtime = runtimeOf(principal);
      this.#unclaimed.delete(stored.id);
    }
    this.#touchClaimed(stored);
  }

  #touchClaimed(stored: StoredBinding): void {
    stored.lastUsedAt = this.#now();
    this.#claimed.delete(stored.id);
    this.#claimed.set(stored.id, stored);
  }

  #detachRuntimeKey(stored: StoredBinding): void {
    if (
      stored.runtimeKey !== null &&
      this.#byRuntimeKey.get(stored.runtimeKey) === stored.id
    ) {
      this.#byRuntimeKey.delete(stored.runtimeKey);
    }
    stored.runtimeKey = null;
  }

  #deleteStored(stored: StoredBinding): void {
    this.#unclaimed.delete(stored.id);
    this.#claimed.delete(stored.id);
    this.#detachRuntimeKey(stored);
    stored.controller.abort();
  }

  #snapshot(stored: StoredBinding): ArtifactBinding {
    const { controller } = stored;
    return {
      artifactId: stored.artifactId,
      contentId: stored.contentId,
      current: () =>
        !controller.signal.aborted &&
        (this.#claimed.get(stored.id) === stored ||
          this.#unclaimed.get(stored.id) === stored),
      entry: stored.entry,
      id: stored.id,
      mode: stored.mode,
      signal: controller.signal,
    };
  }

  #expire(): void {
    const now = this.#now();
    const unclaimedCutoff = now - this.#unclaimedTtlMs;
    for (const stored of this.#unclaimed.values()) {
      if (stored.openedAt > unclaimedCutoff) {
        break;
      }
      this.#deleteStored(stored);
    }
    const claimedCutoff = now - this.#claimedIdleTtlMs;
    for (const stored of this.#claimed.values()) {
      if (stored.lastUsedAt > claimedCutoff) {
        break;
      }
      this.#deleteStored(stored);
    }
  }
}
