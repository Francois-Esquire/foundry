export const OBSERVATION = {
  access: "access",
  agentResult: "agent-result",
  attempt: "attempt",
  create: "create",
  gateway: "gateway-call",
  gatewayUnrecorded: "gateway-calls-unrecorded",
  import: "import",
  power: "power",
  save: "save",
  select: "select",
  settings: "settings",
} as const;

// biome-ignore lint/style/useConsistentTypeDefinitions: A type alias is assignable to the JSON observation data an interface is not.
export type AgentResultObservation = {
  readonly steps: number;
  readonly text: string;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
  };
};

export type SaveActor = "build" | "disk" | "module" | "user";

// biome-ignore lint/style/useConsistentTypeDefinitions: A type alias is assignable to the JSON observation data an interface is not.
export type SourceSaveEvidence = {
  readonly actor: "build" | "disk" | "user";
  readonly artifactId: string;
  readonly contentId: string;
  readonly kind: "release" | "source";
  readonly moduleId: string;
  readonly recoveredFrom?: string;
  readonly tag?: string;
  readonly updatedAt: string;
};

// biome-ignore lint/style/useConsistentTypeDefinitions: A type alias is assignable to the JSON observation data an interface is not.
export type FileSaveEvidence = {
  readonly actor: "module";
  readonly artifactId: string;
  readonly bytes: number;
  readonly contentId: string;
  readonly digest: string;
  readonly kind: "file";
  readonly moduleId: string;
  readonly operation: string;
  readonly path: string;
  readonly updatedAt: string;
};

// biome-ignore lint/style/useConsistentTypeDefinitions: A type alias is assignable to the JSON observation data an interface is not.
type SaveAttempt = {
  readonly artifactId: string;
  readonly kind: "file";
  readonly outcome: "conflict" | "refused" | "stale";
};

// biome-ignore lint/style/useConsistentTypeDefinitions: A type alias is assignable to the JSON observation data an interface is not.
type ModuleAdded = {
  readonly artifactId: string;
  readonly moduleId: string;
};

// biome-ignore lint/style/useConsistentTypeDefinitions: A type alias is assignable to the JSON observation data an interface is not.
export type GatewayCall = {
  readonly capability?: string;
  readonly mode: string;
  readonly runtimeInstanceId: string;
  readonly version?: number;
};

// biome-ignore lint/style/useConsistentTypeDefinitions: A type alias is assignable to the JSON observation data an interface is not.
export type UnrecordedGatewayCalls = {
  readonly count: number;
};

export interface WorksResults {
  readonly [OBSERVATION.attempt]: SaveAttempt;
  readonly [OBSERVATION.create]: FileSaveEvidence | ModuleAdded;
  readonly [OBSERVATION.import]: ModuleAdded;
  readonly [OBSERVATION.save]: FileSaveEvidence | SourceSaveEvidence;
}

interface Recorded {
  readonly data?: unknown;
  readonly kind: string;
  readonly type?: string;
}

const SOURCE_ACTORS: ReadonlySet<unknown> = new Set(["build", "disk", "user"]);

function dataOf(
  observation: Recorded,
  kind: string,
  types: readonly string[]
): Readonly<Record<string, unknown>> | null {
  const { data } = observation;
  return observation.kind === kind &&
    observation.type !== undefined &&
    types.includes(observation.type) &&
    typeof data === "object" &&
    data !== null &&
    !Array.isArray(data)
    ? (data as Readonly<Record<string, unknown>>)
    : null;
}

export function savedEvidence(
  observation: Recorded
): SourceSaveEvidence | null {
  const data = dataOf(observation, "result", [OBSERVATION.save]);
  if (
    !data ||
    (data.kind !== "source" && data.kind !== "release") ||
    !SOURCE_ACTORS.has(data.actor) ||
    typeof data.artifactId !== "string" ||
    typeof data.contentId !== "string" ||
    typeof data.moduleId !== "string" ||
    typeof data.updatedAt !== "string"
  ) {
    return null;
  }
  return data as SourceSaveEvidence;
}

export function fileSaveEvidence(
  observation: Recorded
): FileSaveEvidence | null {
  const data = dataOf(observation, "result", [
    OBSERVATION.save,
    OBSERVATION.create,
  ]);
  if (
    data?.kind !== "file" ||
    data.actor !== "module" ||
    typeof data.artifactId !== "string" ||
    typeof data.bytes !== "number" ||
    typeof data.contentId !== "string" ||
    typeof data.digest !== "string" ||
    typeof data.moduleId !== "string" ||
    typeof data.operation !== "string" ||
    typeof data.path !== "string" ||
    typeof data.updatedAt !== "string"
  ) {
    return null;
  }
  return data as FileSaveEvidence;
}

export function gatewayCall(observation: Recorded): GatewayCall | null {
  const data = dataOf(observation, "effect", [OBSERVATION.gateway]);
  return data && typeof data.mode === "string" ? (data as GatewayCall) : null;
}

export function unrecordedGatewayCalls(observation: Recorded): number {
  const data = dataOf(observation, "effect", [OBSERVATION.gatewayUnrecorded]);
  return typeof data?.count === "number" ? data.count : 0;
}

export function agentResult(
  observation: Recorded
): AgentResultObservation | null {
  const data = dataOf(observation, "result", [OBSERVATION.agentResult]);
  if (
    !data ||
    typeof data.steps !== "number" ||
    typeof data.text !== "string" ||
    typeof data.usage !== "object" ||
    data.usage === null ||
    Array.isArray(data.usage)
  ) {
    return null;
  }
  const usage = data.usage as Readonly<Record<string, unknown>>;
  if (
    typeof usage.inputTokens !== "number" ||
    typeof usage.outputTokens !== "number" ||
    typeof usage.totalTokens !== "number"
  ) {
    return null;
  }
  return {
    steps: data.steps,
    text: data.text,
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
    },
  };
}
