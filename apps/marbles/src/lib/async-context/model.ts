import type { Models } from "@foundry/models";
import type { Usage } from "@foundry/usage";
import type { Output } from "ai";
import type { AgentLike } from "~/lib/definitions/types";

export interface ExecutionContext {
  readonly agentIdOf?: (agent: AgentLike<Output.Output>) => string | undefined;
  readonly cwd: string;
  readonly durable?: (
    key: string,
    work: () => unknown | Promise<unknown>
  ) => Promise<unknown>;
  readonly environment: Readonly<Record<string, string>>;
  readonly models?: Models | undefined;
  readonly providerUsage?: Usage | undefined;
  readonly spawned?: string;
  readonly workspaceId: string;
}
