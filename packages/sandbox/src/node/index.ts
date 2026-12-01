// biome-ignore lint/performance/noBarrelFile: Public Node entry point keeps OS, filesystem, and process adapters out of portable imports.
export { createContainers } from "../containers/containers";
export {
  type ArchiveTransferOptions,
  createArchiveMaterializer,
  transferDirectoryIn,
  transferDirectoryOut,
} from "./archive-transfer";
export { stageCopyOnWrite } from "./copy-on-write";
export { type ResolvedHostMount, resolveHostMountSpecs } from "./mounts";
export {
  type LoopbackPortMapping,
  probeTcp,
  reserveLoopbackPorts,
} from "./network";
export {
  type NodeSandboxPipedProcess,
  prepareSandboxProcess,
} from "./prepare-process";
export { ProcessController, processError } from "./process-controller";
