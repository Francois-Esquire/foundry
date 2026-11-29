import type { RunContext } from "@foundry/queue";
import { Effect } from "effect";

const TEST_JOB_BASE = {
  createdAt: 0,
  handler: { name: "test" },
  id: "jb-test" as const,
  input: null,
  links: {},
  policy: {},
  pool: "default",
  state: { attempt: 1, kind: "active" as const, runId: "rn-test" as const },
};

const TEST_RUN_BASE = {
  attempt: 1,
  id: "rn-test" as const,
  jobId: "jb-test" as const,
  pool: "default",
  revision: 1,
  startedAt: 0,
  state: {
    kind: "running" as const,
    lease: {
      claimedAt: 0,
      owner: { host: "test", instanceId: "i-1", pid: 1, started: null },
    },
  },
};

export function makeRunContext(
  overrides: Partial<RunContext> = {}
): RunContext {
  return {
    checkpoint: undefined,
    job: TEST_JOB_BASE,
    resolutions: new Map(),
    run: TEST_RUN_BASE,
    saveCheckpoint: () => Effect.void,
    signal: new AbortController().signal,
    ...overrides,
  };
}
