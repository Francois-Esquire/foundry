import {
  type AccessRequest,
  Authorization,
  AuthorizationDeniedError,
  type AuthorizationEvent,
  AuthorizationPendingError,
  AuthorizationStateError,
  type Grant,
  grantId,
  type Principal,
  type PrincipalMatcher,
  restrictionId,
  type Scope,
  withPermit,
} from "@foundry/authorization";
import type { AuthorizationStore } from "@foundry/authorization/store";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import { SqliteAuthorizationStore } from "@foundry/authorization/store/sqlite";
import { type CommitEffects, runAfterCommit } from "@foundry/core/storage";
import { describe, expect, it } from "vitest";
import { libsqlDatabases } from "./helpers/sqlite";

const sqlite = libsqlDatabases("memory");

type HostTransaction = <T>(
  work: (view: AuthorizationStore) => Promise<T>
) => Promise<T>;

interface OpenedStore {
  readonly host: HostTransaction;
  readonly store: AuthorizationStore;
}

const stores: readonly (readonly [string, () => Promise<OpenedStore>])[] = [
  [
    "memory",
    () => {
      const store = new MemoryAuthorizationStore();
      return Promise.resolve({
        host: (work) => store.transaction(work),
        store,
      });
    },
  ],
  [
    "sqlite",
    async () => {
      const database = await sqlite.open();
      return {
        host: (work) =>
          database.transaction((tx) =>
            work(new SqliteAuthorizationStore({ database: tx, scope: "authz" }))
          ),
        store: new SqliteAuthorizationStore({ database, scope: "authz" }),
      };
    },
  ],
];

const HOST: Principal = { id: "works", kind: "host" };

const ALICE: Principal = { id: "alice", kind: "user" };

const BOB: Principal = { id: "bob", kind: "user" };

const CAROL: Principal = { id: "carol", kind: "user" };

const AGENT: Principal = {
  attributes: { level: 3, team: "eng" },
  id: "agent-1",
  kind: "agent",
  version: "1.0.0",
};

const WORKER: Principal = { id: "worker", kind: "agent" };

const MODULE: Principal = { id: "mod-a", kind: "module", version: "1.0.0" };

const exact = (principal: Principal): PrincipalMatcher => ({
  kind: "exact",
  principal: { id: principal.id, kind: principal.kind },
});

const ids = (items: readonly { readonly id: string }[]) =>
  items.map((item) => item.id).sort();

function manualClock(start = 1_000_000) {
  let now = start;
  return {
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
  };
}

function sequentialIds(): (prefix: "grt" | "rst") => string {
  let next = 0;
  return (prefix) => {
    next += 1;
    return `${prefix}_${next}`;
  };
}

async function refusal(
  attempt: () => Promise<unknown>
): Promise<{ code: unknown; message: string } | "accepted"> {
  try {
    await attempt();
    return "accepted";
  } catch (error) {
    const { code, message } = error as { code?: unknown; message: string };
    return { code, message };
  }
}

describe.each(stores)("two engines sharing the %s store", (_, open) => {
  it("let one of two racing claims on a one-shot grant win and share one pending request", async () => {
    const { store } = await open();
    const first = new Authorization({ store });
    const second = new Authorization({ store });
    const oneShot = await first.grant({
      holder: exact(AGENT),
      requestedBy: HOST,
      scope: { action: "payment.send", target: { kind: "exact", value: "tx" } },
      usesRemaining: 1,
    });
    const payment: AccessRequest = {
      action: "payment.send",
      principal: AGENT,
      target: "tx",
    };
    const outcomes = await Promise.all([
      first.authorize(payment, "inv-a", { openPending: false }),
      second.authorize(payment, "inv-b", { openPending: false }),
    ]);
    expect(
      outcomes.map((outcome) => outcome.kind).sort(),
      "one claim wins"
    ).toEqual(["denied", "permitted"]);
    expect(await second.getGrant(oneShot.id), "exhausted once").toMatchObject({
      state: "exhausted",
      usesRemaining: 0,
    });

    const input = {
      holder: exact(AGENT),
      invocationId: "inv-gate",
      requestedBy: AGENT,
      scope: { action: "deploy.run", target: { kind: "exact", value: "prod" } },
    } as const;
    const [left, right] = await Promise.all([
      first.request(input),
      second.request(input),
    ]);
    expect(left, "one pending request").toEqual(right);
    expect(
      await first.listGrants({ invocationId: "inv-gate" }),
      "stored once"
    ).toHaveLength(1);
  });
});

describe("an engine over a store without transactions", () => {
  it("serializes its own calls so a one-shot grant is claimed once", async () => {
    const backing = new MemoryAuthorizationStore();
    const plain: AuthorizationStore = {
      commit: (write) => backing.commit(write),
      getClaim: (id) => backing.getClaim(id),
      getGrant: (id) => backing.getGrant(id),
      getRestriction: (id) => backing.getRestriction(id),
      listGrants: (query) => backing.listGrants(query),
      listRestrictions: (query) => backing.listRestrictions(query),
    };
    const auth = new Authorization({ store: plain });
    expect(auth.durability, "defaults to commit durability").toBe("commit");
    await auth.grant({
      holder: exact(AGENT),
      requestedBy: HOST,
      scope: { action: "payment.send", target: { kind: "any" } },
      usesRemaining: 1,
    });
    const payment: AccessRequest = {
      action: "payment.send",
      principal: AGENT,
      target: "tx",
    };
    const outcomes = await Promise.all(
      ["inv-1", "inv-2", "inv-3"].map((id) =>
        auth.authorize(payment, id, { openPending: false })
      )
    );
    expect(outcomes.map((outcome) => outcome.kind)).toEqual([
      "permitted",
      "denied",
      "denied",
    ]);
  });
});

describe.each(stores)("an authority tree on the %s store", (_, open) => {
  it("is issued, delegated, used, approved, restricted, expired, and revoked", async () => {
    const clock = manualClock();
    const { store } = await open();
    const auth = new Authorization({
      clock: clock.now,
      generateId: sequentialIds(),
      isNarrowerDigest: (parent, child) =>
        parent === "digest-wide" && child === "digest-narrow",
      store,
    });
    const events: AuthorizationEvent[] = [];
    const unwatch = auth.watch((event) => {
      events.push(event);
    });
    const unwatchBroken = auth.watch(() => {
      throw new Error("observer failure");
    });

    const read = await auth.grant({
      holder: exact(AGENT),
      reason: "repo access",
      requestedBy: HOST,
      scope: {
        action: "file.read",
        target: { kind: "prefix", value: "/repo/" },
      },
    });
    expect(auth.now(), "exposes injected clock timestamp").toBe(clock.now());
    expect(read, "issued").toMatchObject({
      approvals: [],
      canDelegate: false,
      createdAt: clock.now(),
      id: "grt_1",
      parentIds: [],
      reason: "repo access",
      requiredApprovals: 1,
      revision: 1,
      state: "active",
    });
    const shell = await auth.grant({
      holder: {
        attributes: { team: { op: "eq", value: "eng" } },
        kind: "match",
        principalKind: "agent",
      },
      requestedBy: HOST,
      scope: {
        action: "shell.exec",
        constraints: { command: { op: "commandPrefix", value: "git" } },
        target: { kind: "any" },
      },
      sessionId: "s1",
    });
    const fetchInput = {
      canDelegate: true,
      holder: { kind: "any" },
      issuanceKey: "install:mod-a",
      requestedBy: HOST,
      scope: {
        action: "net.fetch",
        constraints: { host: { op: "domainSuffix", value: "example.com" } },
        target: { kind: "in", values: ["api", "cdn"] },
      },
    } as const;
    const fetch = await auth.grant(fetchInput);
    expect(await auth.grant(fetchInput), "issuance retried").toEqual(fetch);
    const spend = await auth.grant({
      canDelegate: true,
      expiresAt: clock.now() + 60_000,
      holder: exact(ALICE),
      requestedBy: HOST,
      scope: {
        action: "expense.spend",
        constraints: {
          amount: { max: 5000, min: 0, op: "range" },
          currency: { op: "in", values: ["USD", "EUR"] },
        },
        target: { kind: "prefix", value: "cc/eng/" },
      },
      usesRemaining: 5,
    });
    const moduleGrant = await auth.grant({
      canDelegate: true,
      holder: { kind: "exact", principal: MODULE },
      requestedBy: HOST,
      scope: {
        action: "module.invoke",
        constraintsDigest: "digest-wide",
        target: { kind: "exact", value: "cap" },
      },
    });

    const shellRequest: AccessRequest = {
      action: "shell.exec",
      attributes: { command: "git status" },
      principal: AGENT,
      sessionId: "s1",
      target: "/repo",
    };
    const decisions: [string, AccessRequest, unknown][] = [
      [
        "read under the prefix",
        { action: "file.read", principal: AGENT, target: "/repo/a.ts" },
        { grantId: read.id, grantPath: [read.id], kind: "allow" },
      ],
      [
        "read outside the prefix",
        { action: "file.read", principal: AGENT, target: "/etc/passwd" },
        { kind: "ask", reason: "No active grant covers request" },
      ],
      [
        "git in the session",
        shellRequest,
        { grantId: shell.id, grantPath: [shell.id], kind: "allow" },
      ],
      [
        "git outside the session",
        { ...shellRequest, sessionId: undefined },
        { kind: "ask", reason: "No active grant covers request" },
      ],
      [
        "git chained to rm",
        { ...shellRequest, attributes: { command: "git status; rm -rf /" } },
        { kind: "ask", reason: "No active grant covers request" },
      ],
      [
        "git by an agent without a team",
        { ...shellRequest, principal: WORKER },
        { kind: "ask", reason: "No active grant covers request" },
      ],
      [
        "fetch from a subdomain, any case",
        {
          action: "net.fetch",
          attributes: { host: "API.Example.com" },
          principal: BOB,
          target: "api",
        },
        { grantId: fetch.id, grantPath: [fetch.id], kind: "allow" },
      ],
      [
        "fetch from a look-alike domain",
        {
          action: "net.fetch",
          attributes: { host: "badexample.com" },
          principal: BOB,
          target: "api",
        },
        { kind: "ask", reason: "No active grant covers request" },
      ],
      [
        "fetch an unlisted target",
        {
          action: "net.fetch",
          attributes: { host: "example.com" },
          principal: BOB,
          target: "admin",
        },
        { kind: "ask", reason: "No active grant covers request" },
      ],
      [
        "invoke with the digest",
        {
          action: "module.invoke",
          constraintsDigest: "digest-wide",
          principal: MODULE,
          target: "cap",
        },
        { grantId: moduleGrant.id, grantPath: [moduleGrant.id], kind: "allow" },
      ],
      [
        "invoke from another version",
        {
          action: "module.invoke",
          constraintsDigest: "digest-wide",
          principal: { ...MODULE, version: "2.0.0" },
          target: "cap",
        },
        { kind: "ask", reason: "No active grant covers request" },
      ],
      [
        "invoke without the digest",
        { action: "module.invoke", principal: MODULE, target: "cap" },
        { kind: "ask", reason: "No active grant covers request" },
      ],
    ];
    for (const [stage, request, decision] of decisions) {
      expect(await auth.check(request), stage).toEqual(decision);
    }

    const fetchChild = await auth.grant({
      holder: exact(WORKER),
      issuer: HOST,
      parentIds: [fetch.id, fetch.id],
      requestedBy: HOST,
      scope: {
        action: "net.fetch",
        constraints: { host: { op: "domainSuffix", value: "v2.example.com" } },
        target: { kind: "exact", value: "api" },
      },
    });
    expect(fetchChild.parentIds, "parents deduplicated").toEqual([fetch.id]);
    const workerFetch: AccessRequest = {
      action: "net.fetch",
      attributes: { host: "v2.example.com" },
      principal: WORKER,
      target: "api",
    };
    expect(await auth.check(workerFetch), "delegated fetch").toEqual({
      grantId: fetchChild.id,
      grantPath: [fetchChild.id, fetch.id],
      kind: "allow",
    });
    const bobSpend = await auth.grant({
      expiresAt: clock.now() + 30_000,
      holder: exact(BOB),
      issuer: ALICE,
      parentIds: [spend.id],
      requestedBy: ALICE,
      scope: {
        action: "expense.spend",
        constraints: {
          amount: { max: 1000, min: 0, op: "range" },
          currency: { op: "eq", value: "USD" },
        },
        target: { kind: "exact", value: "cc/eng/hw" },
      },
      usesRemaining: 2,
    });
    const moduleChild = await auth.within(store).grant({
      holder: exact(WORKER),
      parentIds: [moduleGrant.id],
      requestedBy: MODULE,
      scope: {
        action: "module.invoke",
        constraintsDigest: "digest-narrow",
        target: { kind: "exact", value: "cap" },
      },
    });
    expect(
      await auth.check({
        action: "module.invoke",
        constraintsDigest: "digest-narrow",
        principal: WORKER,
        target: "cap",
      }),
      "delegated invoke under a narrower digest"
    ).toEqual({
      grantId: moduleChild.id,
      grantPath: [moduleChild.id, moduleGrant.id],
      kind: "allow",
    });

    const spendRequest: AccessRequest = {
      action: "expense.spend",
      attributes: { amount: 500, currency: "USD" },
      principal: BOB,
      target: "cc/eng/hw",
    };
    const first = await auth.authorize(spendRequest, "inv-spend-1");
    if (first.kind !== "permitted") {
      throw new Error(`first spend was ${first.kind}`);
    }
    expect(first.permit.receipt, "first spend receipt").toEqual({
      grantId: bobSpend.id,
      grantPath: [bobSpend.id, spend.id],
      invocationId: "inv-spend-1",
      issuedAt: clock.now(),
    });
    expect(first.permit.signal.aborted, "first spend live").toBe(false);
    first.permit.release();
    first.permit.release();
    expect(await auth.getGrant(bobSpend.id), "child consumed").toMatchObject({
      revision: 2,
      state: "active",
      usesRemaining: 1,
    });
    expect(
      (await auth.getGrant(spend.id))?.usesRemaining,
      "parent consumed"
    ).toBe(4);
    expect(
      await auth.authorize(spendRequest, "inv-spend-1"),
      "replay refused"
    ).toEqual({
      kind: "denied",
      reason: "Invocation inv-spend-1 has already been claimed",
    });
    const replay = await auth.authorize(spendRequest, "inv-spend-1", {
      idempotent: true,
    });
    expect(replay.kind, "idempotent replay").toBe("permitted");
    expect(
      (await auth.getGrant(bobSpend.id))?.usesRemaining,
      "replay consumes nothing"
    ).toBe(1);
    expect(
      await auth.authorize(
        { ...spendRequest, attributes: { amount: 600, currency: "USD" } },
        "inv-spend-1",
        { idempotent: true }
      ),
      "replay of another request"
    ).toEqual({
      kind: "denied",
      reason: "Invocation inv-spend-1 was claimed for a different request",
    });
    expect(
      (await auth.authorize(spendRequest, "inv-spend-2")).kind,
      "second spend"
    ).toBe("permitted");
    expect(await auth.getGrant(bobSpend.id), "child exhausted").toMatchObject({
      state: "exhausted",
      usesRemaining: 0,
    });
    expect(
      await auth.authorize(spendRequest, "inv-spend-3", { openPending: false }),
      "third spend"
    ).toEqual({ kind: "denied", reason: "No active grant covers request" });
    expect(
      (
        await auth.authorize(spendRequest, "inv-spend-2", {
          idempotent: true,
        })
      ).kind,
      "replay of an exhausted grant"
    ).toBe("permitted");
    expect(
      await withPermit(
        auth,
        { action: "file.read", principal: AGENT, target: "/repo/b.ts" },
        "inv-read-1",
        (permit) => Promise.resolve(permit.receipt.grantId)
      ),
      "read inside withPermit"
    ).toBe(read.id);
    const cancel = new AbortController();
    const cancellable = await auth.authorize(
      { action: "file.read", principal: AGENT, target: "/repo/c.ts" },
      "inv-read-2",
      { signal: cancel.signal }
    );
    if (cancellable.kind !== "permitted") {
      throw new Error(`cancellable read was ${cancellable.kind}`);
    }
    cancel.abort("caller cancelled");
    expect(cancellable.permit.signal.reason, "caller cancelled").toBe(
      "caller cancelled"
    );
    cancellable.permit.release();
    const freeze = await auth.restrict({
      kind: "deny",
      reason: "spend freeze",
      scope: { action: "expense.spend", target: { kind: "any" } },
    });
    expect(
      await auth.authorize(spendRequest, "inv-spend-1", { idempotent: true }),
      "replay under a freeze"
    ).toEqual({
      kind: "denied",
      reason: "spend freeze",
      restrictionId: freeze.id,
    });
    await auth.liftRestriction(freeze.id);

    const deployRequest: AccessRequest = {
      action: "deploy.run",
      principal: AGENT,
      target: "prod",
    };
    const pending = await auth.authorize(deployRequest, "inv-deploy", {
      reason: "ship it",
    });
    if (pending.kind !== "pending") {
      throw new Error(`deploy was ${pending.kind}`);
    }
    expect(pending.grant, "deploy pending").toMatchObject({
      holder: {
        kind: "exact",
        principal: { id: "agent-1", kind: "agent", version: "1.0.0" },
      },
      invocationId: "inv-deploy",
      reason: "ship it",
      requestedBy: AGENT,
      scope: { action: "deploy.run", target: { kind: "exact", value: "prod" } },
      state: "pending",
    });
    expect(
      await auth.authorize(deployRequest, "inv-deploy"),
      "deploy retried"
    ).toEqual(pending);
    expect(
      await auth.authorize(
        { ...deployRequest, target: "staging" },
        "inv-deploy"
      ),
      "invocation rebound"
    ).toEqual({
      kind: "denied",
      reason:
        "Invocation inv-deploy is already bound to a different pending grant",
    });
    await expect(
      withPermit(auth, deployRequest, "inv-deploy", () => Promise.resolve()),
      "withPermit while pending"
    ).rejects.toBeInstanceOf(AuthorizationPendingError);
    const approved = await auth.approve(pending.grant.id, {
      approver: HOST,
      reason: "release window",
      rootAuthority: true,
      usesRemaining: 1,
    });
    expect(approved, "deploy approved").toMatchObject({
      approvals: [
        { approver: HOST, at: clock.now(), reason: "release window" },
      ],
      revision: 2,
      state: "active",
      usesRemaining: 1,
    });
    expect(
      await withPermit(auth, deployRequest, "inv-deploy", (permit) =>
        Promise.resolve(permit.receipt.grantId)
      ),
      "deploy runs"
    ).toBe(pending.grant.id);
    await expect(
      withPermit(auth, deployRequest, "inv-deploy-2", () => Promise.resolve(), {
        openPending: false,
      }),
      "withPermit when denied"
    ).rejects.toBeInstanceOf(AuthorizationDeniedError);

    const carolScope: Scope = {
      action: "expense.spend",
      constraints: {
        amount: { max: 3000, min: 0, op: "range" },
        currency: { op: "eq", value: "USD" },
      },
      target: { kind: "exact", value: "cc/eng/hw" },
    };
    const carolInput = {
      expiresAt: clock.now() + 10_000,
      holder: exact(CAROL),
      invocationId: "inv-carol",
      requestedBy: CAROL,
      requiredApprovals: 2,
      scope: carolScope,
      usesRemaining: 1,
    };
    const quorum = await auth.request(carolInput);
    expect(quorum, "quorum requested").toMatchObject({
      requiredApprovals: 2,
      state: "pending",
    });
    expect(await auth.request(carolInput), "quorum re-requested").toEqual(
      quorum
    );
    const afterAlice = await auth.approve(quorum.id, {
      approver: ALICE,
      parentGrantId: spend.id,
      scope: {
        ...carolScope,
        constraints: {
          amount: { max: 2500, min: 0, op: "range" },
          currency: { op: "eq", value: "USD" },
        },
      },
    });
    expect(afterAlice, "first approval").toMatchObject({
      approvals: [{ approver: ALICE, parentGrantId: spend.id }],
      parentIds: [spend.id],
      state: "pending",
    });
    const afterHost = await auth.approve(quorum.id, {
      approver: HOST,
      rootAuthority: true,
    });
    expect(afterHost.state, "second approval").toBe("active");
    const carolRequest: AccessRequest = {
      action: "expense.spend",
      attributes: { amount: 2000, currency: "USD" },
      invocationId: "inv-carol",
      principal: CAROL,
      target: "cc/eng/hw",
    };
    expect(await auth.check(carolRequest), "carol within approval").toEqual({
      grantId: quorum.id,
      grantPath: [quorum.id, spend.id],
      kind: "allow",
    });
    expect(
      (
        await auth.check({
          ...carolRequest,
          attributes: { amount: 2800, currency: "USD" },
        })
      ).kind,
      "carol past the tightened bound"
    ).toBe("ask");
    expect(
      (await auth.check({ ...carolRequest, invocationId: undefined })).kind,
      "carol outside her invocation"
    ).toBe("ask");

    const drop = await auth.request({
      holder: exact(WORKER),
      invocationId: "inv-drop",
      requestedBy: WORKER,
      scope: { action: "db.drop", target: { kind: "exact", value: "main" } },
    });
    expect(
      await auth.deny(drop.id, { approver: HOST, reason: "not during freeze" }),
      "drop denied"
    ).toMatchObject({
      deniedBy: {
        approver: HOST,
        at: clock.now(),
        reason: "not during freeze",
      },
      state: "denied",
    });
    expect(
      await auth.authorize(
        { action: "db.drop", principal: WORKER, target: "main" },
        "inv-drop"
      ),
      "denied invocation"
    ).toEqual({ kind: "denied", reason: "not during freeze" });

    const live = await auth.authorize(workerFetch, "inv-fetch-live");
    const mirror = await auth.grant({
      holder: exact(WORKER),
      requestedBy: HOST,
      scope: {
        action: "net.fetch",
        target: { kind: "exact", value: "mirror" },
      },
    });
    const mirrorFetch: AccessRequest = {
      action: "net.fetch",
      principal: WORKER,
      target: "mirror",
    };
    const mirrored = await auth.authorize(mirrorFetch, "inv-mirror");
    if (mirrored.kind !== "permitted") {
      throw new Error(`mirror fetch was ${mirrored.kind}`);
    }
    if (live.kind !== "permitted") {
      throw new Error(`live fetch was ${live.kind}`);
    }
    const outage = await auth.restrict({
      appliesUnder: fetch.id,
      kind: "deny",
      reason: "vendor outage",
      scope: { action: "net.fetch", target: { kind: "any" } },
    });
    expect(outage, "outage restriction").toMatchObject({
      appliesUnder: fetch.id,
      createdAt: clock.now(),
      kind: "deny",
      revision: 1,
    });
    expect(live.permit.signal.aborted, "live fetch aborted").toBe(true);
    expect(mirrored.permit.signal.aborted, "mirror fetch unaffected").toBe(
      false
    );
    expect(
      (await auth.check(mirrorFetch)).kind,
      "mirror fetch outside the outage"
    ).toBe("allow");
    mirrored.permit.release();
    expect(
      await refusal(() =>
        auth.grant({
          holder: exact(CAROL),
          parentIds: [fetch.id],
          requestedBy: HOST,
          scope: {
            action: "net.fetch",
            constraints: { host: { op: "domainSuffix", value: "example.com" } },
            target: { kind: "exact", value: "cdn" },
          },
        })
      ),
      "delegating under the outage"
    ).toEqual({ code: "denied", message: "vendor outage" });
    expect(live.permit.signal.reason, "abort reason").toMatchObject({
      reason: "vendor outage",
      restrictionId: outage.id,
    });
    live.permit.release();
    expect(await auth.check(workerFetch), "fetch under outage").toEqual({
      kind: "deny",
      reason: "vendor outage",
      restrictionId: outage.id,
    });
    expect(await auth.getRestriction(outage.id), "outage readable").toEqual(
      outage
    );
    await auth.liftRestriction(outage.id);
    expect(await auth.getRestriction(outage.id), "outage lifted").toBeNull();
    expect((await auth.check(workerFetch)).kind, "fetch restored").toBe(
      "allow"
    );

    const direct = await auth.restrict({
      holder: { kind: "match", principalKind: "agent" },
      kind: "require-direct-grant",
      reason: "agents need a direct grant",
      scope: { action: "shell.exec", target: { kind: "any" } },
    });
    expect(await auth.check(shellRequest), "shell needs direct").toEqual({
      kind: "ask",
      reason: "agents need a direct grant",
      restrictionId: direct.id,
    });
    expect(
      await auth.authorize(shellRequest, "inv-shell-0", { openPending: false }),
      "shell refused without direct"
    ).toEqual({
      kind: "denied",
      reason: "agents need a direct grant",
      restrictionId: direct.id,
    });
    const directShell = await auth.grant({
      holder: exact(AGENT),
      requestedBy: HOST,
      scope: { action: "shell.exec", target: { kind: "any" } },
      sessionId: "s1",
    });
    expect(
      (await auth.check(shellRequest)) as { grantId?: string },
      "shell with direct"
    ).toMatchObject({ grantId: directShell.id, kind: "allow" });
    const noRm = await auth.restrict({
      kind: "deny",
      reason: "no rm",
      scope: {
        action: "shell.exec",
        constraints: { command: { op: "commandPrefix", value: "rm -rf" } },
        target: { kind: "any" },
      },
    });
    const disguisedRm = {
      ...shellRequest,
      attributes: { command: "echo ok &&  rm  -rf /tmp" },
    };
    expect(await auth.check(disguisedRm), "disguised rm").toEqual({
      kind: "deny",
      reason: "no rm",
      restrictionId: noRm.id,
    });
    expect(
      await auth.authorize(disguisedRm, "inv-rm"),
      "disguised rm refused"
    ).toEqual({ kind: "denied", reason: "no rm", restrictionId: noRm.id });
    expect(ids(await auth.listRestrictions()), "all restrictions").toEqual(
      ids([direct, noRm])
    );
    expect(
      ids(await auth.listRestrictions({ action: "net.fetch" })),
      "no fetch restrictions"
    ).toEqual([]);

    const queries: [
      string,
      Parameters<Authorization["listGrants"]>[0],
      Grant[],
    ][] = [
      ["exhausted", { state: "exhausted" }, [bobSpend, pending.grant]],
      ["denied or pending", { state: ["denied", "pending"] }, [drop]],
      ["session", { sessionId: "s1" }, [shell, directShell]],
      ["issuance", { issuanceKey: "install:mod-a" }, [fetch]],
      ["invocation", { invocationId: "inv-carol" }, [quorum]],
      ["action", { action: "module.invoke" }, [moduleGrant, moduleChild]],
      ["parent", { parentId: spend.id }, [bobSpend, quorum]],
      [
        "holder",
        { principal: WORKER },
        [fetch, fetchChild, moduleChild, drop, mirror],
      ],
      ["no match", { action: "file.read", state: "revoked" }, []],
    ];
    for (const [stage, query, expected] of queries) {
      expect(ids(await auth.listGrants(query)), `grants by ${stage}`).toEqual(
        ids(expected)
      );
    }
    expect(ids(await auth.listGrants()), "every grant").toHaveLength(13);
    expect(await auth.getGrant(grantId("missing")), "unknown grant").toBeNull();

    clock.advance(30_000);
    expect((await auth.check(carolRequest)).kind, "carol after expiry").toBe(
      "ask"
    );
    clock.advance(30_000);
    expect(
      (
        await auth.check({
          action: "expense.spend",
          attributes: { amount: 10, currency: "EUR" },
          principal: ALICE,
          target: "cc/eng/x",
        })
      ).kind,
      "alice after expiry"
    ).toBe("ask");
    expect(
      await auth.authorize(spendRequest, "inv-spend-1", { idempotent: true }),
      "replay after expiry"
    ).toEqual({
      kind: "denied",
      reason: `Claimed grant ${bobSpend.id} is no longer valid for request`,
    });

    expect(
      await auth.revoke(
        { issuanceKey: "install:mod-a", kind: "issuance" },
        "vendor dropped"
      ),
      "revoke issuance"
    ).toEqual([fetch.id]);
    expect((await auth.check(workerFetch)).kind, "fetch after revoke").toBe(
      "ask"
    );
    expect(
      [
        ...(await auth.revoke(
          { kind: "session", sessionId: "s1" },
          { reason: "session ended" }
        )),
      ].sort(),
      "revoke session"
    ).toEqual(ids([shell, directShell]));
    const reading = await auth.authorize(
      { action: "file.read", principal: AGENT, target: "/repo/d.ts" },
      "inv-read-3"
    );
    expect(
      [
        ...(await auth.revoke({
          kind: "principal",
          principal: { id: "agent-1", kind: "agent" },
        })),
      ].sort(),
      "revoke principal"
    ).toEqual(ids([read, pending.grant]));
    expect(
      reading.kind === "permitted" ? reading.permit.signal.reason : reading,
      "read aborted without a reason"
    ).toMatchObject({ reason: "Grant revoked" });
    expect(
      await auth.revoke({
        kind: "principal",
        principal: { ...WORKER, version: "9" },
      }),
      "revoke another version"
    ).toEqual([]);
    expect(
      await auth.revoke({
        expectedRevision: moduleGrant.revision,
        grantId: moduleGrant.id,
        kind: "grant",
      }),
      "revoke grant"
    ).toEqual([moduleGrant.id]);
    expect(
      await auth.revoke({ grantId: moduleGrant.id, kind: "grant" }),
      "revoke again"
    ).toEqual([]);
    expect(await auth.getGrant(fetch.id), "revoked record").toMatchObject({
      revision: 2,
      revokedAt: clock.now(),
      revokedReason: "vendor dropped",
      state: "revoked",
    });
    await auth.liftRestriction(restrictionId("never-added"));

    unwatch();
    unwatchBroken();
    await auth.grant({
      holder: exact(BOB),
      requestedBy: HOST,
      scope: { action: "after.unwatch", target: { kind: "any" } },
    });
    expect(
      new Set(events.map((event) => event.type)),
      "every event type"
    ).toEqual(
      new Set([
        "grant.approved",
        "grant.consumed",
        "grant.denied",
        "grant.issued",
        "grant.requested",
        "grant.revoked",
        "restriction.added",
        "restriction.lifted",
      ])
    );
    expect(
      events.flatMap((event) =>
        event.type === "grant.consumed"
          ? [[event.invocationId, event.grantId, event.usesRemaining]]
          : []
      ),
      "consumption events"
    ).toEqual([
      ["inv-spend-1", bobSpend.id, 1],
      ["inv-spend-1", spend.id, 4],
      ["inv-spend-2", bobSpend.id, 0],
      ["inv-spend-2", spend.id, 3],
      ["inv-read-1", read.id, undefined],
      ["inv-read-2", read.id, undefined],
      ["inv-deploy", pending.grant.id, 0],
      ["inv-fetch-live", fetchChild.id, undefined],
      ["inv-mirror", mirror.id, undefined],
      ["inv-read-3", read.id, undefined],
    ]);
    expect(
      events.filter((event) => event.type === "grant.revoked"),
      "revocation events"
    ).toHaveLength(4);
  });

  it("blocks only the grants a restriction's holder covers", async () => {
    const auth = new Authorization({ store: (await open()).store });
    const scope: Scope = { action: "file.write", target: { kind: "any" } };
    await auth.restrict({
      holder: exact(WORKER),
      kind: "deny",
      reason: "worker may not write",
      scope,
    });
    await auth.restrict({
      holder: { kind: "match", principalKind: "module" },
      kind: "deny",
      reason: "modules may not write",
      scope,
    });
    await auth.restrict({
      holder: {
        attributes: { team: { op: "eq", value: "ops" } },
        kind: "match",
        principalKind: "user",
      },
      kind: "deny",
      reason: "ops may not write",
      scope,
    });
    const holders: [string, PrincipalMatcher, string | null][] = [
      ["the worker", exact(WORKER), "worker may not write"],
      ["another agent", exact(AGENT), null],
      ["anyone", { kind: "any" }, null],
      ["every agent", { kind: "match", principalKind: "agent" }, null],
      ["a module", exact(MODULE), "modules may not write"],
      [
        "modules on one team",
        {
          attributes: { team: { op: "eq", value: "a" } },
          kind: "match",
          principalKind: "module",
        },
        "modules may not write",
      ],
      ["a user", exact(ALICE), null],
      [
        "ops users",
        {
          attributes: { team: { op: "eq", value: "ops" } },
          kind: "match",
          principalKind: "user",
        },
        "ops may not write",
      ],
      [
        "ops seniors",
        {
          attributes: {
            level: { min: 3, op: "range" },
            team: { op: "eq", value: "ops" },
          },
          kind: "match",
          principalKind: "user",
        },
        "ops may not write",
      ],
    ];
    for (const [stage, holder, blockedBy] of holders) {
      const outcome = await refusal(() =>
        auth.grant({ holder, requestedBy: HOST, scope })
      );
      expect(outcome, stage).toEqual(
        blockedBy === null ? "accepted" : { code: "denied", message: blockedBy }
      );
    }
    const writes: [string, Principal, string][] = [
      ["a developer", { ...ALICE, attributes: { team: "dev" } }, "allow"],
      [
        "an ops user",
        { attributes: { team: "ops" }, id: "dave", kind: "user" },
        "deny",
      ],
      ["the worker", WORKER, "deny"],
    ];
    for (const [stage, principal, kind] of writes) {
      expect(
        (await auth.check({ action: "file.write", principal, target: "/a" }))
          .kind,
        `write by ${stage}`
      ).toBe(kind);
    }
    await auth.restrict({
      holder: { kind: "any" },
      kind: "deny",
      reason: "nobody deletes",
      scope: { action: "file.delete", target: { kind: "any" } },
    });
    expect(
      await refusal(() =>
        auth.grant({
          holder: exact(ALICE),
          requestedBy: HOST,
          scope: { action: "file.delete", target: { kind: "any" } },
        })
      ),
      "a holder under an any-holder deny"
    ).toEqual({ code: "denied", message: "nobody deletes" });
  });

  it("picks the cheapest grant when several cover a request", async () => {
    const clock = manualClock();
    const auth = new Authorization({
      clock: clock.now,
      generateId: sequentialIds(),
      store: (await open()).store,
    });
    const scope: Scope = { action: "job.run", target: { kind: "any" } };
    const job: AccessRequest = {
      action: "job.run",
      principal: AGENT,
      target: "nightly",
    };
    const chosen = async (invocationId?: string) => {
      const decision = await auth.check({ ...job, invocationId });
      return decision.kind === "allow" ? decision.grantId : decision.kind;
    };
    const finite = await auth.grant({
      holder: exact(AGENT),
      requestedBy: HOST,
      scope,
      usesRemaining: 3,
    });
    const finiteLater = await auth.grant({
      holder: exact(AGENT),
      requestedBy: HOST,
      scope,
      usesRemaining: 3,
    });
    expect(await chosen(), "finite grants, same time, by id").toBe(finite.id);
    const bound = await auth.request({
      holder: exact(AGENT),
      invocationId: "inv-bound",
      requestedBy: AGENT,
      scope,
      usesRemaining: 1,
    });
    await auth.approve(bound.id, { approver: HOST, rootAuthority: true });
    expect(await chosen("inv-bound"), "bound finite before unbound").toBe(
      bound.id
    );
    clock.advance(1);
    const broad = await auth.grant({
      holder: { kind: "any" },
      requestedBy: HOST,
      scope,
    });
    expect(await chosen(), "reusable before finite").toBe(broad.id);
    clock.advance(1);
    const direct = await auth.grant({
      holder: exact(AGENT),
      requestedBy: HOST,
      scope,
    });
    expect(await chosen(), "direct before broad").toBe(direct.id);
    clock.advance(1);
    await auth.grant({ holder: exact(AGENT), requestedBy: HOST, scope });
    expect(await chosen(), "older before newer").toBe(direct.id);
    expect(
      await chosen("inv-other"),
      "unbound grants under an invocation"
    ).toBe(direct.id);
    expect(finiteLater.id, "second finite grant").not.toBe(finite.id);
    const reversed: AccessRequest = { ...job, action: "job.reversed" };
    const reversedScope: Scope = { ...scope, action: "job.reversed" };
    const early = await auth.request({
      holder: exact(AGENT),
      invocationId: "inv-early",
      requestedBy: AGENT,
      scope: reversedScope,
      usesRemaining: 1,
    });
    await auth.approve(early.id, { approver: HOST, rootAuthority: true });
    clock.advance(1);
    const wide = await auth.grant({
      holder: { kind: "any" },
      requestedBy: HOST,
      scope: reversedScope,
    });
    clock.advance(1);
    await auth.grant({
      holder: exact(AGENT),
      requestedBy: HOST,
      scope: reversedScope,
      usesRemaining: 1,
    });
    const pick = async (invocationId?: string) => {
      const decision = await auth.check({ ...reversed, invocationId });
      return decision.kind === "allow" ? decision.grantId : decision.kind;
    };
    expect(await pick(), "reusable broad before a newer finite").toBe(wide.id);
    const narrow = await auth.grant({
      holder: exact(AGENT),
      requestedBy: HOST,
      scope: reversedScope,
    });
    expect(await pick("inv-early"), "invocation-bound before reusable").toBe(
      early.id
    );
    expect(await pick("inv-other"), "direct after broad, by holder").toBe(
      narrow.id
    );
  });

  it("defers events to the host's commit and drops them on its rollback", async () => {
    const { host, store } = await open();
    const auth = new Authorization({ store });
    const seen: string[] = [];
    auth.watch((event) => {
      seen.push(event.type);
    });
    const granted = await auth.grant({
      holder: exact(AGENT),
      requestedBy: HOST,
      scope: { action: "file.read", target: { kind: "any" } },
    });
    seen.length = 0;
    const live = await auth.authorize(
      { action: "file.read", principal: AGENT, target: "/a" },
      "inv-live"
    );
    if (live.kind !== "permitted") {
      throw new Error(`live read was ${live.kind}`);
    }
    expect(seen, "consumed at once on a commit-durable store").toEqual([
      "grant.consumed",
    ]);
    seen.length = 0;

    const rolledBack: (() => Promise<void>)[] = [];
    const rollbackEffects: CommitEffects = {
      afterCommit: (operation) => rolledBack.push(operation),
    };
    await expect(
      host(async (view) => {
        expect(view.durability, "host view").toBe("host");
        const bare = new Authorization({ store: view });
        expect(bare.durability, "engine over the view").toBe("host");
        await expect(
          bare.revoke({ grantId: granted.id, kind: "grant" }),
          "mutation without effects"
        ).rejects.toThrow(TypeError);
        const bound = auth.within(view, rollbackEffects);
        await expect(
          bound.authorize(
            { action: "file.read", principal: AGENT, target: "/b" },
            "inv-host"
          ),
          "live permit inside the host"
        ).rejects.toBeInstanceOf(AuthorizationStateError);
        await bound.revoke(
          { grantId: granted.id, kind: "grant" },
          "rolled back"
        );
        await bound.restrict({
          kind: "deny",
          reason: "rolled back",
          scope: { action: "file.read", target: { kind: "any" } },
        });
        throw new Error("host rollback");
      })
    ).rejects.toThrow("host rollback");
    expect(rolledBack, "callbacks handed to the host").toHaveLength(2);
    expect(seen, "nothing seen after rollback").toEqual([]);
    expect(live.permit.signal.aborted, "permit survives rollback").toBe(false);
    expect((await auth.getGrant(granted.id))?.state, "still active").toBe(
      "active"
    );
    expect(await auth.listRestrictions(), "no restriction").toEqual([]);

    const committed: (() => Promise<void>)[] = [];
    const commitEffects: CommitEffects = {
      afterCommit: (operation) => committed.push(operation),
    };
    await host(async (view) => {
      await auth
        .within(view)
        .revoke(
          { grantId: granted.id, kind: "grant" },
          { effects: commitEffects, reason: "committed" }
        );
      expect(live.permit.signal.aborted, "not before commit").toBe(false);
    });
    expect(seen, "nothing before after-commit runs").toEqual([]);
    await runAfterCommit(committed);
    expect(live.permit.signal.aborted, "aborted after commit").toBe(true);
    expect(live.permit.signal.reason, "abort reason").toBeInstanceOf(
      AuthorizationDeniedError
    );
    expect(seen, "revocation seen after commit").toEqual(["grant.revoked"]);
    expect((await auth.getGrant(granted.id))?.revokedReason, "revoked").toBe(
      "committed"
    );
    live.permit.release();
  });

  it("finds affecting restrictions across delegation DAGs, expiry, invocation/session scope, and conservative constraints", async () => {
    const { store } = await open();
    const clock = manualClock(10_000);
    const auth = new Authorization({ clock: clock.now, store });
    const toolScope = (value: string): Scope => ({
      action: "tool.call",
      target: { kind: "exact", value },
    });

    const root = await auth.grant({
      canDelegate: true,
      expiresAt: 20_000,
      holder: exact(ALICE),
      requestedBy: HOST,
      scope: { action: "tool.call", target: { kind: "any" } },
      sessionId: "s1",
    });
    await auth.grant({
      canDelegate: true,
      expiresAt: 20_000,
      holder: exact(AGENT),
      parentIds: [root.id],
      requestedBy: ALICE,
      scope: { action: "tool.call", target: { kind: "prefix", value: "ba" } },
      sessionId: "s1",
    });
    const oneUseRoot = await auth.grant({
      canDelegate: true,
      holder: exact(ALICE),
      requestedBy: HOST,
      scope: toolScope("edit"),
      usesRemaining: 1,
    });
    await auth.grant({
      holder: exact(AGENT),
      parentIds: [oneUseRoot.id],
      requestedBy: ALICE,
      scope: toolScope("edit"),
      usesRemaining: 1,
    });
    const pendingInv = await auth.request({
      canDelegate: true,
      holder: exact(AGENT),
      invocationId: "inv-only",
      requestedBy: AGENT,
      scope: toolScope("write"),
    });
    const invGrant = await auth.approve(pendingInv.id, {
      approver: HOST,
      rootAuthority: true,
    });

    const globalDeny = await auth.restrict({
      kind: "deny",
      reason: "global bash command constraint",
      scope: {
        action: "tool.call",
        constraints: { command: { op: "commandPrefix", value: "rm" } },
        constraintsDigest: "digest-1",
        target: { kind: "exact", value: "bash" },
      },
    });
    const directReq = await auth.restrict({
      holder: { kind: "match", principalKind: "agent" },
      kind: "require-direct-grant",
      reason: "agent needs direct grant for shell prefix",
      scope: { action: "tool.call", target: { kind: "prefix", value: "sh" } },
    });
    await auth.restrict({
      holder: exact(BOB),
      kind: "deny",
      reason: "bob only",
      scope: { action: "tool.call", target: { kind: "any" } },
    });
    const underRoot = await auth.restrict({
      appliesUnder: root.id,
      kind: "deny",
      reason: "under delegating root",
      scope: {
        action: "tool.call",
        target: { kind: "in", values: ["bash", "shell"] },
      },
    });
    const underOneUse = await auth.restrict({
      appliesUnder: oneUseRoot.id,
      kind: "deny",
      reason: "under one-use ancestor",
      scope: toolScope("edit"),
    });
    const underInv = await auth.restrict({
      appliesUnder: invGrant.id,
      kind: "require-direct-grant",
      reason: "under invocation-scoped grant",
      scope: toolScope("write"),
    });

    expect(await auth.restrictionsAffecting(AGENT, [])).toEqual([]);
    const preflightScopes = ["bash", "shell", "edit", "write"].map(toolScope);
    expect(
      ids(
        await auth.restrictionsAffecting(AGENT, preflightScopes, {
          sessionId: "s1",
        })
      )
    ).toEqual(ids([globalDeny, directReq, underRoot, underOneUse]));
    expect(
      ids(
        await auth.restrictionsAffecting(AGENT, preflightScopes, {
          invocationId: "inv-only",
          sessionId: "s1",
        })
      )
    ).toEqual(ids([globalDeny, directReq, underRoot, underOneUse, underInv]));
    expect(
      ids(
        await auth.restrictionsAffecting(AGENT, preflightScopes, {
          sessionId: "s2",
        })
      )
    ).toEqual(ids([globalDeny, directReq, underOneUse]));
    expect(
      ids(
        await auth.restrictionsAffecting(
          AGENT,
          [
            {
              action: "tool.call",
              constraints: { command: { op: "eq", value: "ls" } },
              constraintsDigest: "digest-2",
              target: { kind: "exact", value: "bash" },
            },
          ],
          { sessionId: "s1" }
        )
      )
    ).toEqual(ids([underRoot]));

    await auth.liftRestriction(underOneUse.id);
    const consumed = await auth.authorize(
      { action: "tool.call", principal: AGENT, target: "edit" },
      "inv-consume-one-use"
    );
    expect(consumed.kind).toBe("permitted");
    if (consumed.kind === "permitted") {
      consumed.permit.release();
    }
    await auth.restrict({
      appliesUnder: oneUseRoot.id,
      kind: "deny",
      reason: "under exhausted ancestor",
      scope: toolScope("edit"),
    });
    expect(
      ids(
        await auth.restrictionsAffecting(AGENT, [toolScope("edit")], {
          sessionId: "s1",
        })
      )
    ).toEqual([]);

    clock.advance(10_000);
    expect(
      ids(
        await auth.restrictionsAffecting(AGENT, [toolScope("bash")], {
          sessionId: "s1",
        })
      )
    ).toEqual(ids([globalDeny]));

    const liveRoot = await auth.grant({
      canDelegate: true,
      holder: exact(ALICE),
      requestedBy: HOST,
      scope: { action: "tool.call", target: { kind: "any" } },
    });
    await auth.grant({
      holder: exact(AGENT),
      parentIds: [liveRoot.id],
      requestedBy: ALICE,
      scope: toolScope("read"),
    });
    const underLiveRoot = await auth.restrict({
      appliesUnder: liveRoot.id,
      kind: "deny",
      reason: "under live root",
      scope: toolScope("read"),
    });
    expect(
      ids(await auth.restrictionsAffecting(AGENT, [toolScope("read")]))
    ).toEqual(ids([underLiveRoot]));
    await auth.revoke({ grantId: liveRoot.id, kind: "grant" });
    expect(
      ids(await auth.restrictionsAffecting(AGENT, [toolScope("read")]))
    ).toEqual([]);
  });
});
