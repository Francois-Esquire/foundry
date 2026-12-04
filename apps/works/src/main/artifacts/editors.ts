import type { ContentId } from "@foundry/artifacts";
import {
  isStrictModuleManifest,
  type ModuleCommands,
  type ModuleVersion,
  moduleCapabilityAccessRequest,
  type StrictModuleManifest,
} from "@foundry/modules";
import type { ModuleLibrary } from "../modules/library";
import type { ModulePower } from "../modules/power";
import { moduleInstallationId } from "../modules/runtime/installation";
import { normalizeEditorMime } from "./editor-preferences";
import { ARTIFACT_CAPABILITIES, bindingOnly } from "./gateway/contract";

const BINDING_POLICY = bindingOnly(ARTIFACT_CAPABILITIES.binding);

export interface EditorRegistration {
  readonly mimeTypes: readonly string[];
  readonly mode: "read" | "write";
  readonly moduleId: string;
  readonly moduleName: string;
  readonly release: ContentId;
  readonly view: string;
  readonly viewTitle: string | null;
}

export interface DiscoverEditorsOptions {
  readonly library: Pick<ModuleLibrary, "latestRelease" | "list" | "release">;
  readonly liveApprovals?: boolean;
  readonly onError?: (moduleId: string, error: unknown) => void;
  readonly power: Pick<ModulePower, "get">;
  readonly store: Pick<ModuleCommands, "authorization" | "getGatewayContext">;
}

export type EditorDiscovery = () => Promise<readonly EditorRegistration[]>;

function bindingCapabilityDigest(
  manifest: StrictModuleManifest
): string | null {
  const request = manifest.capabilities.find(
    (candidate) =>
      candidate.capability === ARTIFACT_CAPABILITIES.binding &&
      candidate.version === 1
  );
  if (request === undefined) {
    return null;
  }
  try {
    return BINDING_POLICY.resolve(request.constraints ?? null).digest;
  } catch {
    return null;
  }
}

function registrationsFromVersion(
  module: { readonly id: string; readonly name: string },
  version: ModuleVersion,
  manifest: StrictModuleManifest
): EditorRegistration[] {
  const entries: EditorRegistration[] = [];
  for (const editor of manifest.editors ?? []) {
    const viewDefinition = Object.hasOwn(manifest.views, editor.view)
      ? manifest.views[editor.view]
      : undefined;
    if (viewDefinition === undefined) {
      continue;
    }
    const mimeTypes = [
      ...new Set(
        editor.mimeTypes
          .map(normalizeEditorMime)
          .filter((mime) => mime.length > 0)
      ),
    ];
    if (mimeTypes.length === 0) {
      continue;
    }
    entries.push({
      mimeTypes,
      mode: editor.mode,
      moduleId: module.id,
      moduleName: module.name,
      release: version.contentId,
      view: editor.view,
      viewTitle: viewDefinition.title ?? null,
    });
  }
  return entries;
}

export function discoverEditors(
  options: DiscoverEditorsOptions
): EditorDiscovery {
  const { library, liveApprovals = true, onError, power, store } = options;

  async function moduleRelease(moduleId: string) {
    const state = await power.get(moduleId);
    if (!state.on) {
      return null;
    }
    const context = await store.getGatewayContext(
      moduleInstallationId(moduleId)
    );
    const running =
      context !== null &&
      (context.installation.status === "active" ||
        context.installation.status === "starting");
    if (running) {
      return library.release(moduleId, context.installation.contentId);
    }
    const latest = await library.latestRelease(moduleId);
    if (latest !== null) {
      return latest;
    }
    return context?.installation.contentId
      ? library.release(moduleId, context.installation.contentId)
      : null;
  }

  async function canUseBinding(
    moduleId: string,
    bindingDigest: string
  ): Promise<boolean> {
    const decision = await store.authorization.check(
      moduleCapabilityAccessRequest({
        capability: ARTIFACT_CAPABILITIES.binding,
        constraintsDigest: bindingDigest,
        installationId: moduleInstallationId(moduleId),
        version: 1,
      })
    );
    if (decision.kind === "allow") {
      return true;
    }
    return liveApprovals && decision.kind === "ask";
  }

  async function discoverModuleEditors(module: {
    readonly id: string;
    readonly name: string;
  }): Promise<EditorRegistration[]> {
    const version = await moduleRelease(module.id);
    const manifest = version?.manifest;
    if (!(version && manifest && isStrictModuleManifest(manifest))) {
      return [];
    }
    const entries = registrationsFromVersion(module, version, manifest);
    if (entries.length === 0) {
      return [];
    }
    const bindingDigest = bindingCapabilityDigest(manifest);
    if (bindingDigest === null) {
      return [];
    }
    if (!(await canUseBinding(module.id, bindingDigest))) {
      return [];
    }
    return entries;
  }

  return async () => {
    const modules = await library.list();
    const results = await Promise.allSettled(
      modules.map((module) => discoverModuleEditors(module))
    );
    const registrations: EditorRegistration[] = [];
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index];
      const module = modules[index];
      if (!result) {
        continue;
      }
      if (result.status === "fulfilled") {
        registrations.push(...result.value);
      } else if (module !== undefined) {
        onError?.(module.id, result.reason);
      }
    }
    return registrations;
  };
}
