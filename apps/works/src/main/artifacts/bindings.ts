import { randomBytes } from "node:crypto";
import type { ArtifactId, ContentId } from "@foundry/artifacts";
import type { InstallationId, RuntimeInstanceId } from "@foundry/modules";
import type { ModulePrincipal } from "@foundry/modules/gateway";
import type { ArtifactBinding, ArtifactBindingResolver } from "./gateway/host";

const UNCLAIMED_BINDING_TTL_MS = 30 * 60 * 1000;

interface BindingRuntimeOwner {
  readonly generation: number;
  readonly runtimeInstanceId: RuntimeInstanceId;
}

export interface EditorBinding extends ArtifactBinding {
  readonly installationId: InstallationId;
  readonly moduleId: string;
  readonly release: ContentId;
  readonly runtime: BindingRuntimeOwner | null;
  readonly signal: AbortSignal;
  readonly view: string | null;
}

export interface OpenEditorBindingInput {
  readonly artifactId: ArtifactId;
  readonly contentId: ContentId;
  readonly entry: string;
  readonly installationId: InstallationId;
  readonly mode: "read" | "write";
  readonly moduleId: string;
  readonly release: ContentId;
  readonly view: string;
}

export interface OpenRuntimeBindingInput {
  readonly artifactId: ArtifactId;
  readonly contentId: ContentId;
  readonly entry: string;
  readonly mode: "write";
}

export interface EditorBindingsOptions {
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
  readonly mode: "read" | "write";
  readonly moduleId: string;
  readonly openedAt: number;
  readonly release: ContentId;
  runtime: BindingRuntimeOwner | null;
  readonly view: string | null;
}

function runtimeOf(principal: ModulePrincipal): BindingRuntimeOwner {
  return {
    generation: principal.generation,
    runtimeInstanceId: principal.runtimeInstanceId,
  };
}

function mintToken(): string {
  return randomBytes(32).toString("base64url");
}

export class EditorBindings implements ArtifactBindingResolver {
  readonly #bindings = new Map<string, StoredBinding>();
  readonly #now: () => number;
  readonly #ttlMs: number;

  constructor(options: EditorBindingsOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#ttlMs = options.unclaimedTtlMs ?? UNCLAIMED_BINDING_TTL_MS;
  }

  open(
    input: OpenRuntimeBindingInput,
    principal: ModulePrincipal
  ): EditorBinding {
    this.#expire();
    return this.#insert({
      artifactId: input.artifactId,
      contentId: input.contentId,
      entry: input.entry,
      installationId: principal.installationId,
      mode: input.mode,
      moduleId: principal.moduleId,
      release: principal.contentId,
      runtime: runtimeOf(principal),
      view: null,
    });
  }

  openEditor(input: OpenEditorBindingInput): EditorBinding {
    this.#expire();
    return this.#insert({
      artifactId: input.artifactId,
      contentId: input.contentId,
      entry: input.entry,
      installationId: input.installationId,
      mode: input.mode,
      moduleId: input.moduleId,
      release: input.release,
      runtime: null,
      view: input.view,
    });
  }

  resolve(principal: ModulePrincipal, id: string): EditorBinding | null {
    this.#expire();
    const stored = this.#match(principal, id);
    if (stored === null) {
      return null;
    }
    if (stored.runtime === null) {
      stored.runtime = runtimeOf(principal);
    }
    return this.#snapshot(stored);
  }

  refresh(
    principal: ModulePrincipal,
    id: string,
    contentId: ContentId
  ): EditorBinding | null {
    this.#expire();
    const stored = this.#match(principal, id);
    if (stored === null) {
      return null;
    }
    if (stored.runtime === null) {
      stored.runtime = runtimeOf(principal);
    }
    stored.contentId = contentId;
    return this.#snapshot(stored);
  }

  revoke(id: string): boolean {
    const stored = this.#bindings.get(id);
    if (stored === undefined) {
      return false;
    }
    this.#bindings.delete(id);
    stored.controller.abort();
    return true;
  }

  invalidate(installationId: InstallationId): void {
    for (const [id, stored] of this.#bindings) {
      if (stored.installationId === installationId) {
        this.#bindings.delete(id);
        stored.controller.abort();
      }
    }
  }

  stopped(installationId: InstallationId): void {
    for (const [id, stored] of this.#bindings) {
      if (stored.installationId === installationId && stored.runtime !== null) {
        this.#bindings.delete(id);
        stored.controller.abort();
      }
    }
  }

  close(): void {
    for (const [id, stored] of this.#bindings) {
      this.#bindings.delete(id);
      stored.controller.abort();
    }
  }

  #insert(
    input: Omit<StoredBinding, "controller" | "id" | "openedAt">
  ): EditorBinding {
    const controller = new AbortController();
    const stored: StoredBinding = {
      ...input,
      controller,
      id: mintToken(),
      openedAt: this.#now(),
    };
    this.#bindings.set(stored.id, stored);
    return this.#snapshot(stored);
  }

  #match(principal: ModulePrincipal, id: string): StoredBinding | null {
    const stored = this.#bindings.get(id);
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

  #snapshot(stored: StoredBinding): EditorBinding {
    const { controller } = stored;
    return {
      artifactId: stored.artifactId,
      contentId: stored.contentId,
      current: () =>
        this.#bindings.get(stored.id) === stored && !controller.signal.aborted,
      entry: stored.entry,
      id: stored.id,
      installationId: stored.installationId,
      mode: stored.mode,
      moduleId: stored.moduleId,
      release: stored.release,
      runtime: stored.runtime ? { ...stored.runtime } : null,
      signal: controller.signal,
      view: stored.view,
    };
  }

  #expire(): void {
    const cutoff = this.#now() - this.#ttlMs;
    for (const [id, stored] of this.#bindings) {
      if (stored.runtime === null && stored.openedAt <= cutoff) {
        this.#bindings.delete(id);
        stored.controller.abort();
      }
    }
  }
}
