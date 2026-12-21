import { ReentrantCallError } from "@foundry/lib/turns";
import { TaskError } from "@foundry/tasks";
import { UsageError as UsageDomainError } from "@foundry/usage";
import { DatabaseBusyError } from "~/database/busy";
import { IncompatibleDatabaseError } from "~/database/migrate";
import { UnreadableDatabaseError } from "~/database/open";
import { DuplicateResourceIdError } from "~/database/resource-changes";
import { TaskStorageError } from "~/database/tasks";
import { MissingKnowledgeError } from "~/knowledge";
import { ResourceNotFoundError } from "~/lib/definitions/resources";
import { ConfigurationError } from "~/lib/providers/store";
import { RunEndedError } from "~/lib/runs/followed";
import { RunOutputError } from "~/lib/runs/output";
import {
  NoProcessError,
  ProcessMismatchError,
  ProcessTimeoutError,
} from "~/process/client";
import { DaemonCommandError } from "~/process/contract";
import { ProcessHeldError } from "~/process/instance";
import { RemoteError } from "~/process/protocol";
import { McpConfigError } from "~/setup/mcp";
import { LaunchInputError } from "~/workspace/host";

export class UsageError extends Error {
  override readonly name = "UsageError";
}

export function isActionableError(error: unknown): error is Error {
  return (
    error instanceof UsageError ||
    error instanceof ConfigurationError ||
    error instanceof DaemonCommandError ||
    error instanceof DatabaseBusyError ||
    error instanceof DuplicateResourceIdError ||
    error instanceof IncompatibleDatabaseError ||
    error instanceof LaunchInputError ||
    error instanceof McpConfigError ||
    error instanceof MissingKnowledgeError ||
    error instanceof NoProcessError ||
    error instanceof ProcessMismatchError ||
    error instanceof ProcessTimeoutError ||
    error instanceof ProcessHeldError ||
    error instanceof ReentrantCallError ||
    error instanceof RemoteError ||
    error instanceof ResourceNotFoundError ||
    error instanceof RunEndedError ||
    error instanceof RunOutputError ||
    error instanceof TaskError ||
    error instanceof TaskStorageError ||
    error instanceof UnreadableDatabaseError ||
    error instanceof UsageDomainError
  );
}
