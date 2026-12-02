import type { ContentId } from "@foundry/artifacts";
import {
  isStrictModuleManifest,
  type ModuleCommands,
  type ModuleVersion,
} from "@foundry/modules";
import type { ModuleLibrary } from "../modules/library";
import type { ModulePower } from "../modules/power";
import { moduleInstallationId } from "../modules/runtime/installation";
import { normalizeEditorMime } from "./editor-preferences";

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
  readonly library: Pick<ModuleLibrary, "details" | "list" | "release">;
  readonly power?: Pick<ModulePower, "get">;
  readonly store: Pick<ModuleCommands, "getGatewayContext">;
}

export type EditorDiscovery = () => Promise<readonly EditorRegistration[]>;

function registrationsFromVersion(
  module: { readonly id: string; readonly name: string },
  version: ModuleVersion | null
): EditorRegistration[] {
  const manifest = version?.manifest;
  if (!(version && manifest && isStrictModuleManifest(manifest))) {
    return [];
  }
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
  const { library, power, store } = options;

  async function moduleRelease(moduleId: string) {
    if (power !== undefined) {
      const state = await power.get(moduleId);
      if (!state.on) {
        return null;
      }
    }
    const context = await store.getGatewayContext(
      moduleInstallationId(moduleId)
    );
    const running =
      context !== null &&
      (context.installation.status === "active" ||
        context.installation.status === "starting");
    const details = running ? null : await library.details(moduleId);
    const contentId = running
      ? context.installation.contentId
      : (details?.releases[0]?.contentId ?? context?.installation.contentId);
    return contentId ? library.release(moduleId, contentId) : null;
  }

  return async () => {
    const modules = await library.list();
    const discovered = await Promise.all(
      modules.map(async (module) =>
        registrationsFromVersion(module, await moduleRelease(module.id))
      )
    );
    return discovered.flat();
  };
}
