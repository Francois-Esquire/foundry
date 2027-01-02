export type {
  AvailabilityOptions,
  SettledStatus,
  TaskAvailability,
} from "./availability";
// biome-ignore lint/performance/noBarrelFile: This is a declared package entry point; preserve its public exports.
export { deriveAvailability, isSettled } from "./availability";
export { type TaskFilter, taskFilter } from "./changes";
export {
  TASK_ERROR_CODES,
  TaskConflictError,
  type TaskConflictErrorOptions,
  type TaskConflictKind,
  TaskError,
  type TaskErrorCode,
  TaskNotFoundError,
  TaskRevisionConflictError,
} from "./errors";
export type {
  CreateTaskInput,
  StartOptions,
  TaskDependenciesPatch,
  TaskToken,
  TaskUpdateEntry,
  TaskUpdatePatch,
} from "./operations";
export {
  createTaskInputSchema,
  createTasksInputSchema,
  MAX_BATCH_SIZE,
  taskDependenciesPatchSchema,
  taskUpdateBatchSchema,
  taskUpdateEntrySchema,
  taskUpdatePatchSchema,
} from "./operations";
export type {
  DepthOptions,
  MetadataQuery,
  ReadyQuery,
  TagQuery,
  TaskNode,
  TaskQuery,
  TaskRelations,
} from "./queries";
export {
  depthOptionsSchema,
  readyQuerySchema,
  taskNodeSchema,
  taskPageSchema,
  taskQuerySchema,
  taskRelationsSchema,
} from "./queries";
export type {
  JsonObject,
  Task,
  TaskDelta,
  TaskDependency,
  TaskEvent,
  TaskField,
  TaskId,
  TaskStatus,
} from "./schema";
export {
  depthOfPath,
  MAX_TASK_DEPTH,
  MAX_TASK_PATH_SEGMENT,
  TASK_PATH_SEGMENT_WIDTH,
  TASK_STATUSES,
  taskId,
  taskPathSchema,
  taskSchema,
} from "./schema";
export type {
  TaskSnapshot,
  TaskStore,
  TaskStoreListQuery,
  TaskStoreWrite,
} from "./store/index";
export { Tasks, type TasksOptions } from "./tasks";
