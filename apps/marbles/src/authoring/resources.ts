import { defineSkill, type SkillSource } from "@foundry/agents/skills";
import { canonicalizeJson } from "@foundry/lib/json";
import type { Prompt } from "@foundry/prompts";
import type { Output } from "ai";
import type { AgentDeclaration, DefineAgent } from "~/authoring/instances";
import {
  agentInstance,
  artifactInstance,
  lazySandboxHandle,
  promptFields,
  recipeInstance,
  sandboxInstance,
  workspaceInstance,
} from "~/authoring/instances";
import {
  activeHost,
  instanceRuntime,
  ownRun,
  trackCreatedDeclaration,
} from "~/authoring/runtime";
import { ambient } from "~/lib/async-context";
import type { ManagerArgs } from "~/lib/definitions/bindings";
import {
  activeRunArtifact,
  activeRunEnvironment,
  requireRunArtifact,
} from "~/lib/definitions/context";
import { normalizeSettings } from "~/lib/definitions/output";
import { normalizeSandboxMount } from "~/lib/definitions/sandbox-mount";
import { normalizeSkills, skillSet } from "~/lib/definitions/skills";
import type {
  Agent,
  AgentLike,
  Agents,
  ArtifactDefinition,
  ArtifactFileContent,
  ArtifactFiles,
  ArtifactInstance,
  ArtifactRef,
  ArtifactVersion,
  ArtifactWriteOptions,
  CurrentSandbox,
  DeferredAgent,
  LatestArtifact,
  LoadedWorkspace,
  OutputSpec,
  ResolvedOutput,
  SandboxDefinition,
  Sandboxes,
  SandboxHandle,
  SandboxInstance,
  SandboxSpec,
  SandboxStartOptions,
  ScopedArtifacts,
  ScopedWorkspaces,
  Session,
  SessionOptions,
  SkillSet,
  WorkspaceDefinition,
  WorkspaceHandle,
  WorkspaceInstance,
} from "~/lib/definitions/types";
import {
  ARTIFACTS,
  observable,
  SANDBOXES,
  SESSIONS,
  WORKSPACES,
} from "~/lib/events/source";
import { WORKSPACE_METHODS } from "~/lib/managers/workspace-methods";
import {
  AMBIENT_ARTIFACT_RESOURCE,
  isArtifactDefinition,
} from "~/lib/runs/artifact";
import type { RunEnvironment } from "~/lib/runs/environment";
import { sha256HexSync } from "~/lib/shared/hash";
import { jsonData } from "~/lib/shared/json-data";

function runArgs(): {
  readonly args: ManagerArgs;
  readonly bindings: NonNullable<ReturnType<typeof ownRun>>["bindings"];
} | null {
  const running = ownRun();
  if (running === undefined) {
    return null;
  }
  return {
    args: { frame: running.frame, scope: running.scope, write: running.write },
    bindings: running.bindings,
  };
}

function checkedName(name: string | undefined): string | undefined {
  if (name !== undefined && name.trim() === "") {
    throw new Error("agent(): a name cannot be blank");
  }
  return name;
}

function agentFromFunction<OUTPUT extends OutputSpec, INPUT>(
  name: string | undefined,
  define: DefineAgent<OUTPUT, INPUT>
): DeferredAgent<ResolvedOutput<OUTPUT>, INPUT> {
  if (typeof define !== "function") {
    throw new TypeError(
      `agent(${JSON.stringify(name)}): give it the function that defines it`
    );
  }
  const digest = sha256HexSync(
    canonicalizeJson(["function", define.toString()])
  );
  const id = name ?? `agent-${digest.slice(0, 16)}`;
  const created = recipeInstance<ResolvedOutput<OUTPUT>, INPUT>(
    {
      define: define as unknown as DefineAgent<OutputSpec, unknown>,
      id,
      route: {},
      settings: [],
    },
    { define, digest, explicit: name !== undefined }
  );
  trackCreatedDeclaration(created);
  return created;
}

/**
 * Declares an agent configuration.
 *
 * `prompt` sets the agent's system instructions (not a user turn) and is
 * optional; when omitted it defaults to `""`.
 */
export interface AgentResource extends Agents {
  <OUTPUT extends OutputSpec = never>(
    spec: AgentDeclaration<OUTPUT>
  ): Agent<ResolvedOutput<OUTPUT>>;
  <OUTPUT extends OutputSpec = never, INPUT = undefined>(
    define: DefineAgent<OUTPUT, INPUT>
  ): DeferredAgent<ResolvedOutput<OUTPUT>, INPUT>;
  <OUTPUT extends OutputSpec = never, INPUT = undefined>(
    name: string,
    define: DefineAgent<OUTPUT, INPUT>
  ): DeferredAgent<ResolvedOutput<OUTPUT>, INPUT>;
}

function safeJsonValue(value: unknown, seen: Set<object> = new Set()): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "function") {
    return value.toString();
  }
  if (typeof value !== "object") {
    return null;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  const standard = (
    value as {
      readonly "~standard"?: {
        readonly jsonSchema?: {
          readonly input?: (opts: { readonly target: string }) => unknown;
        };
      };
    }
  )["~standard"];
  if (typeof standard?.jsonSchema?.input === "function") {
    try {
      return safeJsonValue(
        standard.jsonSchema.input({ target: "draft-2020-12" }),
        seen
      );
    } catch {
      // fall through to generic object traversal
    }
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => safeJsonValue(item, seen));
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, member]) => [
        key,
        safeJsonValue(member, seen),
      ])
    );
  } finally {
    seen.delete(value);
  }
}

function agentDigestInput(
  prompt: string | Prompt | undefined,
  config: {
    readonly mcp?: AgentDeclaration["mcp"];
    readonly model?: string;
    readonly provider?: string;
    readonly settings?: unknown;
    readonly skills?: SkillSet;
  }
): unknown {
  if (
    prompt !== undefined &&
    (typeof prompt !== "string" || prompt.trim() !== "")
  ) {
    return typeof prompt === "string"
      ? [prompt]
      : ["prompt", prompt.fingerprint];
  }
  return [
    "agent-config",
    {
      mcp: config.mcp === undefined ? null : safeJsonValue(config.mcp),
      model: config.model ?? null,
      provider: config.provider ?? null,
      settings:
        config.settings === undefined ? null : safeJsonValue(config.settings),
      skills: config.skills === undefined ? null : jsonData(config.skills.ops),
    },
  ];
}

function createAgent<OUTPUT extends OutputSpec = never, INPUT = undefined>(
  spec: AgentDeclaration<OUTPUT> | DefineAgent<OUTPUT, INPUT> | string,
  define?: DefineAgent<OUTPUT, INPUT>
):
  | Agent<ResolvedOutput<OUTPUT>>
  | DeferredAgent<ResolvedOutput<OUTPUT>, INPUT> {
  if (typeof spec === "string") {
    return agentFromFunction(checkedName(spec), define as never);
  }
  if (typeof spec === "function") {
    return agentFromFunction(undefined, spec);
  }
  const { name: given, prompt, settings, skills: givenSkills, ...rest } = spec;
  const fields = promptFields(prompt);
  const normalizedSettings = normalizeSettings(settings);
  const normalizedSkills = normalizeSkills(givenSkills);
  const name = checkedName(given);
  const digest = sha256HexSync(
    canonicalizeJson(
      agentDigestInput(prompt, {
        ...rest,
        settings,
        ...(normalizedSkills === undefined ? {} : { skills: normalizedSkills }),
      })
    )
  );
  const id = name ?? `agent-${digest.slice(0, 16)}`;
  const created = agentInstance<ResolvedOutput<OUTPUT>>(
    {
      id,
      kind: "agent",
      ...rest,
      ...fields,
      ...(normalizedSettings === undefined
        ? {}
        : { settings: normalizedSettings }),
      ...(normalizedSkills === undefined ? {} : { skills: normalizedSkills }),
    },
    { digest, explicit: name !== undefined }
  );
  trackCreatedDeclaration(created);
  return created;
}

export const agent: AgentResource = Object.assign(
  createAgent as AgentResource,
  {
    session<OUTPUT extends Output.Output = never>(
      target: AgentLike<OUTPUT>,
      options?: SessionOptions
    ): Promise<Session<OUTPUT>> {
      const running = runArgs();
      if (running !== null) {
        return running.bindings.agents(running.args).session(target, options);
      }
      return instanceRuntime().then((runtime) =>
        runtime.agents.session(target, options)
      );
    },
  }
);

export interface WorkspaceResource
  extends ScopedWorkspaces,
    Omit<WorkspaceHandle, "git"> {
  (spec: { readonly path: string }): WorkspaceInstance;
}

const currentWorkspaceFallback: WorkspaceHandle = workspaceInstance({
  id: "workspace#current",
  kind: "workspace",
  path: ".",
});

function currentWorkspaceHandle(): WorkspaceHandle {
  const running = runArgs();
  if (running !== null) {
    return running.bindings.workspaces(running.args).current;
  }
  const workflowWorkspace =
    ambient.currentWorkflow.get()?.environment?.workspace;
  if (workflowWorkspace !== undefined) {
    return workflowWorkspace;
  }
  let host: ReturnType<typeof activeHost>;
  try {
    host = activeHost();
  } catch {
    host = undefined;
  }
  return host?.workspaces.current ?? currentWorkspaceFallback;
}

function createWorkspace(spec: { readonly path: string }): WorkspaceInstance {
  if (!spec.path.trim()) {
    throw new Error("workspace(): a path is required");
  }
  const id = `workspace#${sha256HexSync(canonicalizeJson({ path: spec.path })).slice(0, 16)}`;
  return workspaceInstance({
    id,
    kind: "workspace",
    path: spec.path,
  });
}

const workspaceMethodDescriptors = Object.fromEntries(
  WORKSPACE_METHODS.map((name) => [
    name,
    {
      enumerable: true,
      value(...args: unknown[]) {
        const active = currentWorkspaceHandle();
        return (Reflect.get(active, name) as (...values: unknown[]) => unknown)(
          ...args
        );
      },
    },
  ])
);

Object.defineProperties(createWorkspace, {
  ...workspaceMethodDescriptors,
  current: {
    enumerable: true,
    get: currentWorkspaceHandle,
  },
  load: {
    enumerable: true,
    value(
      ref: WorkspaceDefinition | { readonly path: string }
    ): Promise<LoadedWorkspace> {
      const running = runArgs();
      if (running !== null) {
        return running.bindings.workspaces(running.args).load(ref);
      }
      return instanceRuntime().then((runtime) => runtime.workspaces.load(ref));
    },
  },
  root: {
    enumerable: true,
    get(): string {
      return currentWorkspaceHandle().root;
    },
  },
});

export const workspace: WorkspaceResource =
  createWorkspace as WorkspaceResource;

export interface SandboxResource extends Sandboxes {
  readonly current: CurrentSandbox | null;
  (spec: SandboxSpec): SandboxInstance;
}

function createSandbox(spec: SandboxSpec): SandboxInstance {
  if ("files" in spec && Object.keys(spec.files).length === 0) {
    throw new Error("sandbox({ files }): give it at least one file");
  }
  const normalizedSpec: SandboxSpec =
    !("files" in spec) && spec.mount !== undefined
      ? { ...spec, mount: normalizeSandboxMount(spec.mount) }
      : spec;
  const id = `sandbox#${sha256HexSync(canonicalizeJson(jsonData(normalizedSpec))).slice(0, 16)}`;
  return sandboxInstance({
    id,
    kind: "sandbox",
    ...normalizedSpec,
  });
}

export const sandbox: SandboxResource = Object.assign(
  createSandbox as SandboxResource,
  {
    open(id: string): Promise<SandboxHandle> {
      const running = runArgs();
      if (running !== null) {
        return running.bindings.sandboxes(running.args).open(id);
      }
      return instanceRuntime().then((runtime) => runtime.sandboxes.open(id));
    },
    start(
      spec: SandboxDefinition | SandboxSpec,
      options?: SandboxStartOptions
    ): Promise<SandboxHandle> {
      const running = runArgs();
      if (running !== null) {
        return running.bindings.sandboxes(running.args).start(spec, options);
      }
      return instanceRuntime().then((runtime) =>
        runtime.sandboxes.start(spec, options)
      );
    },
  }
);

const currentSandboxes = new WeakMap<RunEnvironment, CurrentSandbox>();

function currentSandbox(): CurrentSandbox | null {
  const environment = activeRunEnvironment();
  const spec = environment?.sandboxSpec ?? null;
  if (environment === undefined || spec === null) {
    return null;
  }
  let handle = currentSandboxes.get(environment);
  if (handle === undefined) {
    handle = lazySandboxHandle(
      spec,
      async () => {
        const started = await environment.sandbox();
        if (started === null) {
          throw new Error("sandbox.current: no sandbox is active for this run");
        }
        return started;
      },
      () => environment.sandboxState
    );
    currentSandboxes.set(environment, handle);
  }
  return handle;
}

Object.defineProperty(sandbox, "current", {
  enumerable: true,
  get: currentSandbox,
});

export interface ArtifactResource
  extends Omit<ScopedArtifacts, "get" | "latest" | "write"> {
  files(): Promise<readonly string[]>;
  get(artifact?: ArtifactRef): ReturnType<ScopedArtifacts["get"]>;
  readonly id: string | null;
  latest(artifact?: ArtifactRef): Promise<LatestArtifact | undefined>;
  readonly populated: boolean;
  read(path: string): Promise<Uint8Array | undefined>;
  readText(path: string): Promise<string | undefined>;
  write(
    artifact: ArtifactDefinition,
    files: ArtifactFiles,
    options?: ArtifactWriteOptions
  ): Promise<ArtifactVersion>;
  write(
    path: string,
    content: ArtifactFileContent,
    options?: ArtifactWriteOptions
  ): Promise<ArtifactVersion>;
  write(
    files: ArtifactFiles,
    options?: ArtifactWriteOptions
  ): Promise<ArtifactVersion>;
  (spec: { readonly name: string; readonly type: string }): ArtifactInstance;
}

function artifactsManager(): Promise<ScopedArtifacts> {
  const running = runArgs();
  if (running !== null) {
    return Promise.resolve(running.bindings.artifacts(running.args));
  }
  return instanceRuntime().then((runtime) => runtime.artifacts);
}

function createArtifact(spec: {
  readonly name: string;
  readonly type: string;
}): ArtifactInstance {
  if (!(spec.name.trim() && spec.type.trim())) {
    throw new Error("artifact(): a name and a type are required");
  }
  const id = `artifact#${sha256HexSync(canonicalizeJson({ name: spec.name, type: spec.type })).slice(0, 16)}`;
  return artifactInstance({
    id,
    kind: "artifact",
    ...spec,
  });
}

Object.defineProperties(createArtifact, {
  [AMBIENT_ARTIFACT_RESOURCE]: { value: true },
  create: {
    enumerable: true,
    value: (...args: Parameters<ScopedArtifacts["create"]>) =>
      artifactsManager().then((manager) => manager.create(...args)),
  },
  files: {
    enumerable: true,
    value: (): Promise<readonly string[]> =>
      activeRunArtifact()?.files() ?? Promise.resolve([]),
  },
  get: {
    enumerable: true,
    value: (ref?: ArtifactRef) =>
      ref === undefined
        ? (activeRunArtifact()?.get() ?? Promise.resolve(null))
        : artifactsManager().then((manager) => manager.get(ref)),
  },
  getContent: {
    enumerable: true,
    value: (...args: Parameters<ScopedArtifacts["getContent"]>) =>
      artifactsManager().then((manager) => manager.getContent(...args)),
  },
  id: {
    enumerable: true,
    get: (): string | null => activeRunArtifact()?.id ?? null,
  },
  latest: {
    enumerable: true,
    value: (ref?: ArtifactRef) =>
      ref === undefined
        ? (activeRunArtifact()?.latest() ?? Promise.resolve(undefined))
        : artifactsManager().then((manager) => manager.latest(ref)),
  },
  listContents: {
    enumerable: true,
    value: (...args: Parameters<ScopedArtifacts["listContents"]>) =>
      artifactsManager().then((manager) => manager.listContents(...args)),
  },
  populated: {
    enumerable: true,
    get: (): boolean => activeRunArtifact()?.populated ?? false,
  },
  read: {
    enumerable: true,
    value: (path: string): Promise<Uint8Array | undefined> =>
      activeRunArtifact()?.read(path) ?? Promise.resolve(undefined),
  },
  readFile: {
    enumerable: true,
    value: (...args: Parameters<ScopedArtifacts["readFile"]>) =>
      artifactsManager().then((manager) => manager.readFile(...args)),
  },
  readRoot: {
    enumerable: true,
    value: (...args: Parameters<ScopedArtifacts["readRoot"]>) =>
      artifactsManager().then((manager) => manager.readRoot(...args)),
  },
  readText: {
    enumerable: true,
    value: (path: string): Promise<string | undefined> =>
      activeRunArtifact()?.readText(path) ?? Promise.resolve(undefined),
  },
  write: {
    enumerable: true,
    value: (
      first: ArtifactDefinition | ArtifactFiles | string,
      second?: ArtifactFiles | ArtifactFileContent | ArtifactWriteOptions,
      third?: ArtifactWriteOptions
    ): Promise<ArtifactVersion> => {
      if (isArtifactDefinition(first) && second !== undefined) {
        return artifactsManager().then((manager) =>
          manager.write(first, second as ArtifactFiles, third)
        );
      }
      let current: ReturnType<typeof requireRunArtifact>;
      try {
        current = requireRunArtifact("artifact.write()");
      } catch (error) {
        return Promise.reject(error);
      }
      if (typeof first === "string") {
        return current.write(first, second as ArtifactFileContent, third);
      }
      return current.write(
        first as ArtifactFiles,
        second as ArtifactWriteOptions | undefined
      );
    },
  },
});

export const artifact: ArtifactResource = createArtifact as ArtifactResource;

export const skills = {
  define(source: SkillSource | Prompt) {
    return defineSkill(source);
  },
  load(): SkillSet {
    return skillSet([{ kind: "load" }]);
  },
  none(): SkillSet {
    return skillSet([]);
  },
};

observable(agent, SESSIONS);
observable(artifact, ARTIFACTS);
observable(sandbox, SANDBOXES);
observable(workspace, WORKSPACES);
