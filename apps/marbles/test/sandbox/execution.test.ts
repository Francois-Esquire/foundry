import { createMemoryAuthorization } from "@foundry/agents/authorization";
import type { HarnessTurnDriver } from "@foundry/agents/harness";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import type { Container } from "@foundry/sandbox";
import { beforeEach, expect, it, vi } from "vitest";
import { GUEST_HARNESSES } from "~/host/guest/credentials";
import { FIRST_PARTY_DRIVERS } from "~/host/guest/drivers";
import { prepareGuest } from "~/host/guest/prepare";
import type { SandboxHandle } from "~/lib/definitions/types";
import type { Execution } from "~/lib/providers/plugins";
import { createSandboxSession } from "~/lib/sandbox";
import { codex as codexPlugin } from "~/providers/codex";

const seen = vi.hoisted(() => ({
  auth: [] as unknown[],
  codex: [] as unknown[],
  driven: [] as unknown[],
  routes: [] as unknown[],
}));

vi.mock("@foundry/agents/harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@foundry/agents/harness")>()),
  createDriverSession: (settings: { model: unknown }, driver: unknown) => {
    seen.driven.push(driver);
    seen.routes.push(settings.model);
    return { sessionId: "session" };
  },
}));
vi.mock("@foundry/models/drivers/codex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@foundry/models/drivers/codex")>()),
  createCodexDriver: (options: unknown) => {
    seen.codex.push(options);
    return { first: "party" };
  },
}));
vi.mock("~/host/guest/prepare", () => ({
  prepareGuest: async () => ({
    environment: { HOME: "/guest" },
    executable: "/opt/foundry/bin/codex",
  }),
}));
vi.mock("~/lib/sandbox/session-state", () => ({
  assertGuestSessionState: async () => undefined,
}));

const testGuests = {
  "claude-code": {
    ...GUEST_HARNESSES["claude-code"],
    authenticate: async (options: unknown) => {
      seen.auth.push(options);
      return { apiKey: "key", kind: "apiKey" as const };
    },
  },
  codex: {
    ...GUEST_HARNESSES.codex,
    authenticate: async (options: unknown) => {
      seen.auth.push(options);
      return { apiKey: "key", kind: "apiKey" as const };
    },
  },
};

const container = {
  env: {},
  processes: { spawn: vi.fn() },
  row: { nativeId: "guest-1" },
} as unknown as Container;

function open(execution?: Execution, wireModelId?: string) {
  return createSandboxSession({
    agentId: "coder",
    container,
    drivers: FIRST_PARTY_DRIVERS,
    ...(execution ? { execution } : {}),
    guests: testGuests,
    harness: "codex",
    hostCwd: process.cwd(),
    instructions: "inspect",
    modelId: wireModelId === undefined ? "gpt-5.5" : "sol",
    options: {
      authority: { authorization: createMemoryAuthorization() },
      sandbox: {} as SandboxHandle,
    },
    prepareGuest,
    provider: "work-codex",
    sessionId: "session",
    signal: new AbortController().signal,
    store: new MemorySessionStore(),
    ...(wireModelId === undefined ? {} : { wireModelId }),
    write: () => undefined,
  });
}

function codex(id: string, env: Record<string, string>): Execution {
  const { execution } = codexPlugin.create({
    env,
    id,
    models: [],
    scope: "machine",
    settings: {},
  });
  if (!execution) {
    throw new Error("Codex instances run in a guest");
  }
  return execution;
}

beforeEach(() => {
  seen.auth.length = 0;
  seen.codex.length = 0;
  seen.driven.length = 0;
  seen.routes.length = 0;
});

it("uses the selected wire ID while keeping the sandbox session route", async () => {
  await open(codex("work-codex", {}), "gpt-6.10-sol");
  expect(seen.auth).toEqual([
    expect.objectContaining({ modelId: "gpt-6.10-sol" }),
  ]);
  expect(seen.codex).toEqual([
    expect.objectContaining({ modelId: "gpt-6.10-sol" }),
  ]);
  expect(seen.routes).toEqual([
    { harness: "codex", id: "sol", provider: "work-codex" },
  ]);
});

it("drives a guest CLI with the provider instance's own driver and environment", async () => {
  const driver = { custom: true } as unknown as HarnessTurnDriver;
  const execution: Execution = {
    ...codex("work-codex", { CODEX_HOME: "/work" }),
    driver: vi.fn(() => driver),
  };
  await open(execution);
  expect(execution.driver).toHaveBeenCalledWith(
    expect.objectContaining({
      auth: { apiKey: "key", kind: "apiKey" },
      guest: {
        environment: { HOME: "/guest" },
        executable: "/opt/foundry/bin/codex",
      },
    })
  );
  expect(seen.driven).toEqual([driver]);
  expect(seen.auth).toEqual([
    expect.objectContaining({ env: { CODEX_HOME: "/work" } }),
  ]);
  expect(seen.codex).toEqual([]);
});

it("gives a first-party instance the first-party driver", async () => {
  await open(codex("codex", {}));
  expect(seen.codex).toEqual([
    expect.objectContaining({
      binPath: "/opt/foundry/bin/codex",
      env: { HOME: "/guest" },
    }),
  ]);
});

it("falls back to the first-party driver, with no instance environment, when no execution is supplied", async () => {
  await open();
  expect(seen.codex).toHaveLength(1);
  expect(seen.driven).toEqual([{ first: "party" }]);
  expect(seen.auth).toEqual([
    expect.not.objectContaining({ env: expect.anything() }),
  ]);
});

it("does not override a per-session Claude OAuth token with an execution API key", async () => {
  const driver = { custom: true } as unknown as HarnessTurnDriver;
  await createSandboxSession({
    agentId: "coder",
    container,
    drivers: FIRST_PARTY_DRIVERS,
    execution: {
      ...codex("claude-work", {}),
      apiKey: "execution-key",
      driver: vi.fn(() => driver),
      harness: "claude-code",
    },
    guests: testGuests,
    harness: "claude-code",
    hostCwd: process.cwd(),
    instructions: "inspect",
    modelId: "sonnet",
    options: {
      authority: { authorization: createMemoryAuthorization() },
      oauthToken: "session-oauth-token",
      sandbox: {} as SandboxHandle,
    },
    prepareGuest,
    provider: "claude-work",
    sessionId: "session",
    signal: new AbortController().signal,
    store: new MemorySessionStore(),
    write: () => undefined,
  });
  expect(seen.auth).toEqual([
    expect.objectContaining({ oauthToken: "session-oauth-token" }),
  ]);
  expect(seen.auth[0]).not.toHaveProperty("apiKey");
});
