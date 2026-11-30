export type {
  CollectInput,
  DeclaredObserver,
  ModuleSource,
  WorkspaceDeclaration,
  WorkspaceDeclarationItem,
  WorkspaceInput,
  WorkspaceModule,
} from "~/authoring/catalog";
// biome-ignore lint/performance/noBarrelFile: This is the public package entry point for programmatic hosts.
export { Catalog, collectCatalog } from "~/authoring/catalog";
export { defineWorkspace, moduleSource } from "~/authoring/declarations";
export * from "~/lib/index";
