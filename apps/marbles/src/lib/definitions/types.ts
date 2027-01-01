import type {
  CompactionSettings,
  HarnessAuthoritySettings,
  HarnessQuestionCallback,
  HarnessSession,
  TurnOptions as HarnessTurnOptions,
  RuntimeMode,
  SessionHarness,
  TurnCallSettings,
} from "@foundry/agents/harness";
import type { PermissionProfile } from "~/lib/managers/permission-profiles";

export type {
  PermissionCapability,
  PermissionPreset,
  PermissionProfile,
  PortablePermissionProfile,
} from "~/lib/managers/permission-profiles";

import type { McpServerDefinition } from "@foundry/agents/mcp";
import type {
  SessionInput,
  SessionMessage,
  SessionStream,
  SessionUsage,
} from "@foundry/agents/session";
import type { Skill, SkillSource } from "@foundry/agents/skills";
import type {
  ArtifactResolved,
  Content,
  ContentResolved,
  ContentSummary,
  CreateArtifactInput,
  FileInput,
  FileResolved,
} from "@foundry/artifacts";
import type { Authorization, GrantId } from "@foundry/authorization";
import type { JsonValue } from "@foundry/lib/json";
import type { Prompt, Referenceable } from "@foundry/prompts";
import type {
  Container,
  ContainerRowStatus,
  ContainerSpecInput,
  CopyOnWriteDiff,
  CopyOnWriteDiffOptions,
  SandboxCommand,
  SandboxExecOptions,
  SandboxExecResult,
} from "@foundry/sandbox";
import type {
  Workspace as PackageWorkspace,
  WorkspaceGit,
} from "@foundry/workspaces";
import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from "@standard-schema/spec";
import type {
  DeepPartial,
  InferGenerateOutput,
  Output,
  StreamTextResult,
  ToolSet,
} from "ai";
import type { Exec } from "~/lib/commands";
import type {
  AGENT_PROMPT,
  SANDBOX_PERSISTENT,
} from "~/lib/definitions/handles";
import type {
  RunStats,
  SessionActivity,
  SessionCollection,
  SessionStats,
} from "~/lib/runs/session-tracker";
import type { Log } from "~/lib/shared/log";

export type {
  RunStats,
  SessionActivity,
  SessionCollection,
  SessionStats,
  TokenStats,
  TrackedSession,
  TrackedSessionKind,
} from "~/lib/runs/session-tracker";

export interface SkillOp {
  readonly glob?: string;
  readonly kind: "load" | "add" | "pick" | "skill";
  readonly names?: readonly string[];
  readonly skill?: Skill;
}

export type SkillEntry = string | Skill | SkillSource | Prompt;

export type SkillsInput = SkillSet | readonly SkillEntry[];

export interface SkillSet {
  add(source: SkillEntry): SkillSet;
  readonly kind: "skills";
  readonly ops: readonly SkillOp[];
  pick(...names: readonly string[]): SkillSet;
}

export type OutputSpec =
  | Output.Output
  | (StandardSchemaV1 & StandardJSONSchemaV1);

export type ResolvedOutput<OUTPUT extends OutputSpec = never> = [
  OUTPUT,
] extends [never]
  ? never
  : OUTPUT extends Output.Output
    ? OUTPUT
    : OUTPUT extends StandardSchemaV1<unknown, infer VALUE>
      ? Output.Output<VALUE, DeepPartial<VALUE>, never>
      : never;

export type TurnOptions<OUTPUT extends OutputSpec = never> = Omit<
  HarnessTurnOptions<never>,
  "output"
> & {
  output?: OUTPUT;
};

export type AgentTurnOptions<OUTPUT extends OutputSpec = never> =
  TurnOptions<OUTPUT> & {
    readonly cwd?: string;
  };

export type AgentSettings<OUTPUT extends OutputSpec = never> = Omit<
  TurnCallSettings<never>,
  "output"
> & {
  output?: OUTPUT;
};

export type AgentMcpServer = Omit<McpServerDefinition, "enabled">;

export interface AgentRoute {
  readonly model?: string;
  readonly provider?: string;
}

export type TurnInput = SessionInput | Prompt;

export interface AgentDefinition<OUTPUT extends Output.Output = never>
  extends AgentRoute {
  readonly id: string;
  readonly kind: "agent";
  readonly mcp?: readonly AgentMcpServer[];
  /**
   * System instructions for the agent (not a user turn).
   * Defaults to `""` when omitted from `agent({ ... })`.
   */
  readonly prompt: string;
  readonly settings?: AgentSettings<OUTPUT>;
  readonly skills?: SkillSet;
  readonly [AGENT_PROMPT]?: Prompt;
}

export interface WorkspaceDefinition {
  readonly id: string;
  readonly kind: "workspace";
  readonly path: string;
}

export type SandboxResources = NonNullable<ContainerSpecInput["resources"]>;

interface SandboxOptions
  extends Pick<
    ContainerSpecInput,
    | "expose"
    | "labels"
    | "lifetime"
    | "network"
    | "publicEnvironment"
    | "secrets"
    | "workdir"
  > {
  readonly auth?: string;
  readonly resources?: SandboxResources;
}

export type SandboxMountAccess = "read-write" | "read-only" | "copy-on-write";

export type SandboxMount =
  | "none"
  | "."
  | WorkspaceDefinition
  | { readonly root: string };

export interface SandboxStartOptions {
  readonly mount?: SandboxMount;
}

export interface ImageSandbox extends SandboxOptions {
  readonly access?: SandboxMountAccess;
  readonly executable?: boolean;
  readonly image?: string;
  readonly mount?: SandboxMount;
  readonly target?: string;
}

export interface FilesSandbox extends SandboxOptions {
  readonly files: Readonly<Record<string, string>>;
  readonly image?: string;
}

export type SandboxSpec = ImageSandbox | FilesSandbox;

export type SandboxDefinition = SandboxSpec & {
  readonly kind: "sandbox";
  readonly id: string;
};

export interface PersistentSandboxOptions {
  readonly key?: string;
}

export interface PersistentSandboxMeta {
  readonly key: string;
}

export type PersistentSandbox = SandboxInstance & {
  readonly [SANDBOX_PERSISTENT]: PersistentSandboxMeta;
};

export type SandboxPolicy =
  | boolean
  | SandboxSpec
  | SandboxDefinition
  | SandboxInstance
  | PersistentSandbox;

export type WorktreeCleanup = "always" | "on-success" | "never";

export type WorktreeConnectTarget = string | { readonly root: string };

export interface WorktreeBranchContext {
  readonly input: Readonly<Record<string, unknown>>;
  readonly name: string;
  readonly runId: string;
}

export interface WorktreeConnectContext {
  readonly input: Readonly<Record<string, unknown>>;
  readonly name: string;
  readonly runId: string;
}

export interface CutWorktreePolicy {
  readonly base?: string;
  readonly branch?: string | ((context: WorktreeBranchContext) => string);
  readonly cleanup?: WorktreeCleanup;
  readonly connect?: never;
  readonly ifNotGit?: "skip" | "error";
  readonly sameRepository?: never;
}

export interface ConnectedWorktreePolicy {
  readonly base?: never;
  readonly branch?: never;
  readonly cleanup?: never;
  readonly connect:
    | WorktreeConnectTarget
    | ((context: WorktreeConnectContext) => WorktreeConnectTarget);
  readonly ifNotGit?: never;
  readonly sameRepository?: boolean;
}

export type WorktreePolicy = CutWorktreePolicy | ConnectedWorktreePolicy;

export interface ExecutionConfig {
  readonly pool?: string;
  readonly profile?: PermissionProfile;
  readonly sandbox?: SandboxPolicy;
  readonly workspace?: WorkspaceDefinition;
  readonly worktree?: boolean | WorktreePolicy;
}

export interface ArtifactDefinition {
  readonly id: string;
  readonly kind: "artifact";
  readonly name: string;
  readonly type: string;
}

// biome-ignore lint/style/useConsistentTypeDefinitions: Type alias gives SessionRef an implicit index signature for JSON metadata without an open [key: string] signature.
export type SessionRef = {
  readonly id: string;
  readonly implementation?: string;
  readonly input?: JsonValue;
  readonly instance?: string;
  readonly model?: string;
  readonly noInput?: true;
  readonly provider?: string;
};

type SessionAuthorityOverride = Partial<
  Pick<
    HarnessAuthoritySettings,
    | "approvalHook"
    | "authorization"
    | "onApprovalRequest"
    | "principalAttributes"
  >
>;

interface SharedSessionOptions {
  readonly allowHandoff?: boolean;
  readonly authority?: SessionAuthorityOverride;
  readonly compaction?: boolean | Partial<CompactionSettings>;
  readonly profile?: PermissionProfile;
  readonly question?: HarnessQuestionCallback;
  readonly runtimeMode?: RuntimeMode;
  readonly session?: SessionRef | Session<Output.Output>;
}

interface HostSessionOptions extends SharedSessionOptions {
  readonly apiKey?: never;
  readonly authorization?: Authorization;
  readonly cwd?: string;
  readonly maxTurns?: number;
  readonly oauthToken?: never;
  readonly sandbox?: false;
}

export interface SandboxAgentOptions extends SharedSessionOptions {
  readonly apiKey?: string;
  readonly cwd?: never;
  readonly maxTurns?: never;
  readonly oauthToken?: string;
  readonly sandbox: SandboxHandle | SandboxInstance;
}

export type SessionOptions = HostSessionOptions | SandboxAgentOptions;

export type SessionReply<OUTPUT extends Output.Output = never> =
  SessionMessage & {
    readonly text: string;
    readonly output: InferGenerateOutput<OUTPUT>;
    readonly usage: SessionUsage;
    readonly result?: StreamTextResult<
      ToolSet,
      Record<string, unknown>,
      OUTPUT
    >;
  };

export interface Session<DEFAULT extends Output.Output = never> {
  readonly agentId: string;
  generate<OUTPUT extends OutputSpec = DEFAULT>(
    input: TurnInput,
    options?: TurnOptions<OUTPUT>
  ): Promise<SessionReply<ResolvedOutput<OUTPUT>>>;
  readonly harness: SessionHarness | HarnessSession;
  readonly ref: SessionRef;
  readonly stats: SessionStats;
  readonly status: SessionActivity;
  stream<OUTPUT extends OutputSpec = DEFAULT>(
    input: TurnInput,
    options?: TurnOptions<OUTPUT>
  ): SessionStream<ResolvedOutput<OUTPUT>>;
}

interface AgentCalls<DEFAULT extends Output.Output> {
  generate<OUTPUT extends OutputSpec = DEFAULT>(
    input: TurnInput,
    options?: AgentTurnOptions<OUTPUT>
  ): Promise<SessionReply<ResolvedOutput<OUTPUT>>>;
  session(options?: SessionOptions): Promise<Session<DEFAULT>>;
  stream<OUTPUT extends OutputSpec = DEFAULT>(
    input: TurnInput,
    options?: AgentTurnOptions<OUTPUT>
  ): SessionStream<ResolvedOutput<OUTPUT>>;
}

export type AgentChanges<OUTPUT extends OutputSpec = OutputSpec> =
  AgentRoute & {
    readonly settings?: AgentSettings<OUTPUT>;
  };

export interface Agent<DEFAULT extends Output.Output = never>
  extends AgentDefinition<DEFAULT>,
    AgentCalls<DEFAULT>,
    Referenceable<"agent"> {
  extend<OUTPUT extends OutputSpec = DEFAULT>(
    changes: AgentChanges<OUTPUT>
  ): Agent<ResolvedOutput<OUTPUT>>;
}

declare const DEFERRED_OUTPUT: unique symbol;

export interface DeferredAgent<
  DEFAULT extends Output.Output = never,
  INPUT = undefined,
> extends AgentRoute,
    AgentCalls<DEFAULT>,
    Referenceable<"agent"> {
  extend<OUTPUT extends OutputSpec = DEFAULT>(
    changes: AgentChanges<OUTPUT> & { readonly input?: INPUT }
  ): DeferredAgent<ResolvedOutput<OUTPUT>, INPUT>;
  readonly id: string;
  readonly input?: INPUT;
  readonly kind: "agent";
  readonly prompt?: never;
  readonly [DEFERRED_OUTPUT]?: DEFAULT;
}

export type AgentLike<OUTPUT extends Output.Output = never> =
  | AgentDefinition<OUTPUT>
  | DeferredAgent<OUTPUT, unknown>;

export type WorkspaceInstance = WorkspaceDefinition & WorkspaceHandle;

export type SandboxInstance = SandboxDefinition &
  Pick<
    SandboxHandle,
    | "close"
    | "commands"
    | "diff"
    | "exec"
    | "ports"
    | "processes"
    | "services"
    | "shell"
    | "volumes"
  > & {
    readonly filesystem: SandboxHandle["files"];
    persistent(options?: PersistentSandboxOptions): PersistentSandbox;
  };

export interface ArtifactInstance extends ArtifactDefinition {
  latest(): Promise<LatestArtifact | undefined>;
  write(
    files: ArtifactFiles,
    options?: ArtifactWriteOptions
  ): Promise<ArtifactVersion>;
}

export interface Agents {
  session<OUTPUT extends Output.Output = never>(
    agent: AgentLike<OUTPUT>,
    options?: SessionOptions
  ): Promise<Session<OUTPUT>>;
}

export type {
  OpenWorktreeOptions,
  WorkspaceGit,
  WorkspaceWorktree,
  WorktreeOptions,
} from "@foundry/workspaces";

export type WorkspaceHandle = Pick<
  PackageWorkspace,
  | "createFile"
  | "entries"
  | "files"
  | "read"
  | "readBytes"
  | "readText"
  | "refresh"
  | "registration"
  | "save"
  | "scan"
  | "summary"
  | "write"
> & {
  readonly git: WorkspaceGit;
  readonly root: string;
};

export type LoadedWorkspace = WorkspaceHandle &
  Pick<PackageWorkspace, "id" | "source">;

export interface ScopedWorkspaces {
  readonly current: WorkspaceHandle;
  load(
    ref: WorkspaceDefinition | { readonly path: string }
  ): Promise<LoadedWorkspace>;
}

export type {
  CopyOnWriteDiff,
  CopyOnWriteDiffOptions,
  CopyOnWriteExtractOptions,
} from "@foundry/sandbox";

export type SandboxHandle = Omit<Container, "row"> & {
  readonly diff?: (
    options?: CopyOnWriteDiffOptions
  ) => Promise<CopyOnWriteDiff>;
  exec(
    command: SandboxCommand,
    options?: SandboxExecOptions
  ): Promise<SandboxExecResult>;
};

export type CurrentSandbox = SandboxSpec &
  Pick<
    SandboxHandle,
    | "commands"
    | "diff"
    | "exec"
    | "ports"
    | "processes"
    | "services"
    | "shell"
    | "volumes"
  > & {
    readonly filesystem: SandboxHandle["files"];
    readonly id: string | null;
    readonly status:
      | "configured"
      | Extract<ContainerRowStatus, "starting" | "running">;
  };

export type CurrentSandboxState = Pick<CurrentSandbox, "id" | "status">;

export interface Sandboxes {
  open(id: string): Promise<SandboxHandle>;
  start(
    sandbox: SandboxDefinition | SandboxSpec,
    options?: SandboxStartOptions
  ): Promise<SandboxHandle>;
}

export type ArtifactFileContent = string | Uint8Array | FileInput;

export type ArtifactFiles = Readonly<Record<string, ArtifactFileContent>>;

export interface RunArtifactLink {
  readonly artifactId: string;
  readonly contentId: string;
}

export interface RunArtifact {
  files(): Promise<readonly string[]>;
  get(): Promise<ArtifactResolved | null>;
  readonly id: string;
  latest(): Promise<LatestArtifact | undefined>;
  readonly populated: boolean;
  read(path: string): Promise<Uint8Array | undefined>;
  readText(path: string): Promise<string | undefined>;
  resolve(): Promise<RunArtifactLink | undefined>;
  readonly versionId: string | undefined;
  write(
    path: string,
    content: ArtifactFileContent,
    options?: ArtifactWriteOptions
  ): Promise<ArtifactVersion>;
  write(
    files: ArtifactFiles,
    options?: ArtifactWriteOptions
  ): Promise<ArtifactVersion>;
}

type AsJson<T> = T extends string | number | boolean | null | undefined
  ? T
  : T extends Date
    ? string
    : T extends readonly (infer U)[]
      ? readonly AsJson<U>[]
      : T extends object
        ? { readonly [K in keyof T]: AsJson<T[K]> }
        : T;

export type ArtifactVersion = AsJson<Content>;

export type ArtifactRef = ArtifactDefinition | string;

export interface ArtifactWriteOptions {
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly replace?: boolean;
}

export interface LatestArtifact {
  bytes(path: string): Promise<Uint8Array | undefined>;
  text(path: string): Promise<string | undefined>;
  readonly version: ArtifactVersion;
}

export interface ScopedArtifacts {
  create(
    input: Pick<
      CreateArtifactInput,
      "freeze" | "metadata" | "name" | "type"
    > & {
      readonly entries?: ArtifactFiles;
    }
  ): Promise<ArtifactVersion>;
  get(artifact: ArtifactRef): Promise<ArtifactResolved | null>;
  getContent(versionId: string): Promise<ContentResolved | null>;
  latest(artifact: ArtifactRef): Promise<LatestArtifact | undefined>;
  listContents(artifact: ArtifactRef): Promise<readonly ContentSummary[]>;
  readFile(versionId: string, path: string): Promise<FileResolved | null>;
  readRoot(versionId: string): Promise<FileResolved | null>;
  write(
    artifact: ArtifactDefinition,
    files: ArtifactFiles,
    options?: ArtifactWriteOptions
  ): Promise<ArtifactVersion>;
}

export interface Question {
  readonly body?: string;
  readonly choices?: readonly string[];
  readonly key?: string;
  readonly title: string;
}

export interface ApprovalRequest {
  readonly body?: string;
  readonly grantId?: GrantId;
  readonly key?: string;
  readonly title: string;
}

export interface Approval {
  readonly approved: boolean;
  readonly grantId?: GrantId;
  readonly note?: string;
}

export interface Ask {
  approval(request: ApprovalRequest): Promise<Approval>;
  question(question: Question): Promise<string>;
}

export type FeedArtifactInput =
  | ArtifactRef
  | ArtifactVersion
  | RunArtifact
  | RunArtifactLink
  | ((spec: {
      readonly name: string;
      readonly type: string;
    }) => ArtifactInstance);

export interface FeedPostInput {
  readonly artifact?: FeedArtifactInput;
  readonly caption?: string;
  readonly images?: readonly string[];
  readonly key?: string;
  readonly media?: readonly string[];
  readonly milestone?: boolean;
  readonly title: string;
  readonly video?: string | readonly string[];
}

export interface Feed {
  readonly log: Log;
  post(entry: FeedPostInput): Promise<void>;
}

export interface Stream {
  pipe<T>(source: ReadableStream<T> | AsyncIterable<T>): Promise<void>;
  write(value: unknown): void;
}

export interface Run {
  abort(reason?: unknown): void;
  readonly active: boolean;
  readonly ask: Ask;
  readonly cwd: string | null;
  readonly exec: Exec;
  readonly id: string | null;
  readonly path: readonly string[] | null;
  readonly session: SessionRef | null;
  readonly sessions: SessionCollection;
  readonly signal: AbortSignal | null;
  readonly stats: RunStats;
  readonly stream: Stream;
}
