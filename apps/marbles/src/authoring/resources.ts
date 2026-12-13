import { defineSkill, type SkillSource } from "@foundry/agents/skills";
import { canonicalizeJson } from "@foundry/lib/json";
import type { Output } from "ai";
import type { AgentDeclaration, DefineAgent } from "~/authoring/instances";
import {
  agentInstance,
  artifactInstance,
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
import type {
  Agent,
  AgentLike,
  Agents,
  ArtifactInstance,
  DeferredAgent,
  LoadedWorkspace,
  SandboxDefinition,
  Sandboxes,
  SandboxHandle,
  SandboxInstance,
  SandboxSpec,
  ScopedArtifacts,
  ScopedWorkspaces,
  Session,
  SessionOptions,
  SkillOp,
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

function agentFromFunction<OUTPUT extends Output.Output, INPUT>(
  name: string | undefined,
  define: DefineAgent<OUTPUT, INPUT>
): DeferredAgent<OUTPUT, INPUT> {
  if (typeof define !== "function") {
    throw new TypeError(
      `agent(${JSON.stringify(name)}): give it the function that defines it`
    );
  }
  const digest = sha256HexSync(
    canonicalizeJson(["function", define.toString()])
  );
  const id = name ?? `agent-${digest.slice(0, 16)}`;
  const created = recipeInstance<OUTPUT, INPUT>(
    {
      define: define as unknown as DefineAgent<Output.Output, unknown>,
      id,
      route: {},
      settings: [],
    },
    { define, digest, explicit: name !== undefined }
  );
  trackCreatedDeclaration(created);
  return created;
}

export interface AgentResource extends Agents {
  <OUTPUT extends Output.Output = never>(
    spec: AgentDeclaration<OUTPUT>
  ): Agent<OUTPUT>;
  <OUTPUT extends Output.Output = never, INPUT = undefined>(
    define: DefineAgent<OUTPUT, INPUT>
  ): DeferredAgent<OUTPUT, INPUT>;
  <OUTPUT extends Output.Output = never, INPUT = undefined>(
    name: string,
    define: DefineAgent<OUTPUT, INPUT>
  ): DeferredAgent<OUTPUT, INPUT>;
}

function createAgent<OUTPUT extends Output.Output = never, INPUT = undefined>(
  spec: AgentDeclaration<OUTPUT> | DefineAgent<OUTPUT, INPUT> | string,
  define?: DefineAgent<OUTPUT, INPUT>
): Agent<OUTPUT> | DeferredAgent<OUTPUT, INPUT> {
  if (typeof spec === "string") {
    return agentFromFunction(checkedName(spec), define as never);
  }
  if (typeof spec === "function") {
    return agentFromFunction(undefined, spec);
  }
  const { name: given, prompt, ...rest } = spec;
  const fields = promptFields(prompt);
  if (!fields.prompt.trim()) {
    throw new Error("agent(): a prompt is required");
  }
  const name = checkedName(given);
  const digest = sha256HexSync(
    canonicalizeJson(
      typeof prompt === "string" ? [prompt] : ["prompt", prompt.fingerprint]
    )
  );
  const id = name ?? `agent-${digest.slice(0, 16)}`;
  const created = agentInstance<OUTPUT>(
    {
      id,
      kind: "agent",
      ...rest,
      ...fields,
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

export interface WorkspaceResource extends ScopedWorkspaces, WorkspaceHandle {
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
  git: {
    enumerable: true,
    get() {
      return currentWorkspaceHandle().git;
    },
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
  withWorktree: {
    enumerable: true,
    value(...args: unknown[]) {
      const active = currentWorkspaceHandle();
      return (active.withWorktree as (...values: unknown[]) => unknown)(
        ...args
      );
    },
  },
});

export const workspace: WorkspaceResource =
  createWorkspace as WorkspaceResource;

export interface SandboxResource extends Sandboxes {
  (spec: SandboxSpec): SandboxInstance;
}

function createSandbox(spec: SandboxSpec): SandboxInstance {
  if ("files" in spec && Object.keys(spec.files).length === 0) {
    throw new Error("sandbox({ files }): give it at least one file");
  }
  const id = `sandbox#${sha256HexSync(canonicalizeJson(jsonData(spec))).slice(0, 16)}`;
  return sandboxInstance({
    id,
    kind: "sandbox",
    ...spec,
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
    start(spec: SandboxDefinition | SandboxSpec): Promise<SandboxHandle> {
      const running = runArgs();
      if (running !== null) {
        return running.bindings.sandboxes(running.args).start(spec);
      }
      return instanceRuntime().then((runtime) => runtime.sandboxes.start(spec));
    },
  }
);

export interface ArtifactResource extends ScopedArtifacts {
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

export const artifact: ArtifactResource = Object.assign(
  createArtifact as ArtifactResource,
  {
    create: (...args: Parameters<ScopedArtifacts["create"]>) =>
      artifactsManager().then((manager) => manager.create(...args)),
    get: (...args: Parameters<ScopedArtifacts["get"]>) =>
      artifactsManager().then((manager) => manager.get(...args)),
    getContent: (...args: Parameters<ScopedArtifacts["getContent"]>) =>
      artifactsManager().then((manager) => manager.getContent(...args)),
    latest: (...args: Parameters<ScopedArtifacts["latest"]>) =>
      artifactsManager().then((manager) => manager.latest(...args)),
    listContents: (...args: Parameters<ScopedArtifacts["listContents"]>) =>
      artifactsManager().then((manager) => manager.listContents(...args)),
    readFile: (...args: Parameters<ScopedArtifacts["readFile"]>) =>
      artifactsManager().then((manager) => manager.readFile(...args)),
    readRoot: (...args: Parameters<ScopedArtifacts["readRoot"]>) =>
      artifactsManager().then((manager) => manager.readRoot(...args)),
    write: (...args: Parameters<ScopedArtifacts["write"]>) =>
      artifactsManager().then((manager) => manager.write(...args)),
  }
);

function skillSet(ops: readonly SkillOp[]): SkillSet {
  return {
    add(source) {
      if (typeof source !== "string") {
        const skill = "manifest" in source ? defineSkill(source) : source;
        if (!skill.name.trim()) {
          throw new Error("skills.add(): a skill needs a name");
        }
        return skillSet([...ops, { kind: "skill", skill }]);
      }
      if (!source.trim()) {
        throw new Error("skills.add(): a glob is required");
      }
      return skillSet([...ops, { glob: source, kind: "add" }]);
    },
    kind: "skills",
    ops,
    pick(...names) {
      if (names.length === 0) {
        throw new Error("skills.pick(): name at least one skill");
      }
      return skillSet([...ops, { kind: "pick", names }]);
    },
  };
}

export const skills = {
  define(source: SkillSource) {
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
