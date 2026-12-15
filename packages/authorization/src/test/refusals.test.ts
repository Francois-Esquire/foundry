import {
  type AccessRequest,
  Authorization,
  AuthorizationStateError,
  grantId,
  type Principal,
  type PrincipalMatcher,
  type Scope,
} from "@foundry/authorization";
import type { AuthorizationStore } from "@foundry/authorization/store";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import { SqliteAuthorizationStore } from "@foundry/authorization/store/sqlite";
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

const exact = (principal: Principal): PrincipalMatcher => ({
  kind: "exact",
  principal: { id: principal.id, kind: principal.kind },
});

function manualClock(start = 1_000_000) {
  let now = start;
  return {
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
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

describe.each(stores)("authority tree refusals on the %s store", (_, open) => {
  it("refuses every change that would break the authority tree", async () => {
    const clock = manualClock();
    const auth = new Authorization({
      clock: clock.now,
      store: (await open()).store,
    });
    const spendScope = (max: number, target = "cc/x"): Scope => ({
      action: "expense.spend",
      constraints: { amount: { max, op: "range" } },
      target: { kind: "exact", value: target },
    });
    const parent = await auth.grant({
      canDelegate: true,
      expiresAt: clock.now() + 60_000,
      holder: exact(ALICE),
      requestedBy: HOST,
      scope: {
        action: "expense.spend",
        constraints: { amount: { max: 1000, op: "range" } },
        target: { kind: "prefix", value: "cc/" },
      },
      sessionId: "s1",
      usesRemaining: 3,
    });
    const notDelegable = await auth.grant({
      holder: exact(ALICE),
      requestedBy: HOST,
      scope: { action: "expense.spend", target: { kind: "any" } },
    });
    const pending = await auth.request({
      expiresAt: clock.now() + 10_000,
      holder: exact(BOB),
      requestedBy: BOB,
      scope: spendScope(500),
      sessionId: "s1",
      usesRemaining: 2,
    });
    const wide = await auth.request({
      expiresAt: clock.now() + 10_000,
      holder: exact(BOB),
      requestedBy: BOB,
      scope: spendScope(2000),
      sessionId: "s1",
      usesRemaining: 2,
    });
    const keyed = {
      holder: exact(BOB),
      issuanceKey: "k",
      requestedBy: HOST,
      scope: { action: "tool.run", target: { kind: "any" } },
      usesRemaining: 2,
    } as const;
    await auth.grant(keyed);
    const bound = {
      holder: exact(BOB),
      invocationId: "inv-bound",
      requestedBy: BOB,
      scope: { action: "tool.run", target: { kind: "exact", value: "a" } },
    } as const;
    await auth.request(bound);
    const stale = {
      expiresAt: clock.now(),
      holder: exact(BOB),
      invocationId: "inv-stale",
      requestedBy: BOB,
      scope: { action: "tool.stale", target: { kind: "exact", value: "b" } },
    } as const;
    const stalePending = await auth.request(stale);
    const pendingDrop = await auth.request({
      holder: exact(BOB),
      requestedBy: BOB,
      scope: { action: "db.drop", target: { kind: "exact", value: "main" } },
    });
    const blocker = await auth.restrict({
      kind: "deny",
      reason: "drop blocked",
      scope: { action: "db.drop", target: { kind: "any" } },
    });
    const lapsing = await auth.grant({
      canDelegate: true,
      holder: exact(ALICE),
      requestedBy: HOST,
      scope: { action: "report.read", target: { kind: "any" } },
    });
    const quorum = await auth.request({
      holder: exact(BOB),
      requestedBy: BOB,
      requiredApprovals: 2,
      scope: { action: "report.read", target: { kind: "exact", value: "q4" } },
    });
    await auth.approve(quorum.id, {
      approver: ALICE,
      parentGrantId: lapsing.id,
    });
    await auth.revoke({ grantId: lapsing.id, kind: "grant" });
    const child = {
      expiresAt: clock.now() + 1000,
      holder: exact(BOB),
      issuer: ALICE,
      parentIds: [parent.id],
      requestedBy: ALICE,
      scope: spendScope(100),
      sessionId: "s1",
      usesRemaining: 1,
    };
    const request: AccessRequest = {
      action: "tool.run",
      principal: BOB,
      target: "a",
    };
    const nope = grantId("nope");

    const cases: [string, () => Promise<unknown>, string, string][] = [
      [
        "blank invocation",
        () => auth.authorize(request, " "),
        "validation",
        "invocationId must be a non-empty string",
      ],
      [
        "blank action",
        () =>
          auth.grant({
            ...keyed,
            issuanceKey: undefined,
            scope: { action: "", target: { kind: "any" } },
          }),
        "validation",
        "scope.action must be a non-empty string",
      ],
      [
        "no approvals",
        () =>
          auth.request({
            ...bound,
            invocationId: undefined,
            requiredApprovals: 0,
          }),
        "validation",
        "requiredApprovals must be a positive safe integer",
      ],
      [
        "fractional uses",
        () => auth.grant({ ...keyed, usesRemaining: 1.5 }),
        "validation",
        "usesRemaining must be a positive safe integer",
      ],
      [
        "endless expiry",
        () => auth.grant({ ...keyed, expiresAt: Number.POSITIVE_INFINITY }),
        "validation",
        "expiresAt must be a finite number",
      ],
      [
        "blank denial",
        () => auth.deny(pending.id, { approver: HOST, reason: "" }),
        "validation",
        "reason must be a non-empty string",
      ],
      [
        "blank restriction",
        () =>
          auth.restrict({
            kind: "deny",
            reason: " ",
            scope: { action: "x", target: { kind: "any" } },
          }),
        "validation",
        "reason must be a non-empty string",
      ],
      [
        "blank approval scope",
        () =>
          auth.approve(pending.id, {
            approver: HOST,
            rootAuthority: true,
            scope: { action: "", target: { kind: "any" } },
          }),
        "validation",
        "scope.action must be a non-empty string",
      ],
      [
        "taken grant id",
        () => auth.grant({ ...keyed, id: parent.id, issuanceKey: undefined }),
        "validation",
        `Grant id ${parent.id} already exists`,
      ],
      [
        "taken request id",
        () =>
          auth.request({ ...bound, id: parent.id, invocationId: undefined }),
        "validation",
        `Grant id ${parent.id} already exists`,
      ],
      [
        "taken restriction id",
        () =>
          auth.restrict({
            id: blocker.id,
            kind: "deny",
            reason: "again",
            scope: { action: "x", target: { kind: "any" } },
          }),
        "validation",
        `Restriction id ${blocker.id} already exists`,
      ],
      [
        "approve unknown",
        () => auth.approve(nope, { approver: HOST, rootAuthority: true }),
        "not_found",
        "grant nope was not found",
      ],
      [
        "deny unknown",
        () => auth.deny(nope, { approver: HOST, reason: "no" }),
        "not_found",
        "grant nope was not found",
      ],
      [
        "revoke unknown",
        () => auth.revoke({ grantId: nope, kind: "grant" }),
        "not_found",
        "grant nope was not found",
      ],
      [
        "approve under unknown parent",
        () =>
          auth.approve(pending.id, { approver: ALICE, parentGrantId: nope }),
        "not_found",
        "grant nope was not found",
      ],
      [
        "stale revision",
        () =>
          auth.revoke({
            expectedRevision: 99,
            grantId: parent.id,
            kind: "grant",
          }),
        "revision_conflict",
        `Grant ${parent.id} revision conflict: expected 99, got 1`,
      ],
      [
        "approve active",
        () => auth.approve(parent.id, { approver: HOST, rootAuthority: true }),
        "invalid_state",
        `Cannot approve grant ${parent.id} in state active`,
      ],
      [
        "deny active",
        () => auth.deny(parent.id, { approver: HOST, reason: "no" }),
        "invalid_state",
        `Cannot deny grant ${parent.id} in state active`,
      ],
      [
        "approve expired",
        () =>
          auth.approve(stalePending.id, {
            approver: HOST,
            rootAuthority: true,
          }),
        "invalid_state",
        `Grant ${stalePending.id} has expired`,
      ],
      [
        "self approval",
        () => auth.approve(pending.id, { approver: BOB, rootAuthority: true }),
        "invalid_state",
        "Self-approval is not permitted",
      ],
      [
        "second approval by one approver",
        () => auth.approve(quorum.id, { approver: ALICE, rootAuthority: true }),
        "invalid_state",
        `Approver user:alice has already approved grant ${quorum.id}`,
      ],
      [
        "no authority",
        () => auth.approve(pending.id, { approver: ALICE }),
        "invalid_state",
        "Approval requires either parentGrantId or rootAuthority: true",
      ],
      [
        "widened approval",
        () =>
          auth.approve(pending.id, {
            approver: HOST,
            rootAuthority: true,
            scope: spendScope(900),
          }),
        "invalid_state",
        "Approval scope cannot widen the requested grant scope",
      ],
      [
        "later approval expiry",
        () =>
          auth.approve(pending.id, {
            approver: HOST,
            expiresAt: clock.now() + 20_000,
            rootAuthority: true,
          }),
        "invalid_state",
        "Approval expiresAt cannot exceed the requested grant expiration",
      ],
      [
        "more approved uses",
        () =>
          auth.approve(pending.id, {
            approver: HOST,
            rootAuthority: true,
            usesRemaining: 5,
          }),
        "invalid_state",
        "Approval usesRemaining cannot exceed the requested grant uses",
      ],
      [
        "other approved session",
        () =>
          auth.approve(pending.id, {
            approver: HOST,
            rootAuthority: true,
            sessionId: "s2",
          }),
        "invalid_state",
        "Approval sessionId cannot change an existing session restriction",
      ],
      [
        "approved delegation",
        () =>
          auth.approve(pending.id, {
            approver: HOST,
            canDelegate: true,
            rootAuthority: true,
          }),
        "invalid_state",
        "Approval cannot enable delegation on a non-delegable grant request",
      ],
      [
        "approver without the parent",
        () =>
          auth.approve(pending.id, {
            approver: CAROL,
            parentGrantId: parent.id,
          }),
        "invalid_state",
        `Approver does not hold parent grant ${parent.id}`,
      ],
      [
        "approver under a non-delegable parent",
        () =>
          auth.approve(pending.id, {
            approver: ALICE,
            parentGrantId: notDelegable.id,
          }),
        "invalid_state",
        "Approver parent grant chain is inactive, expired, non-delegable, or cyclic",
      ],
      [
        "approval wider than the parent",
        () =>
          auth.approve(wide.id, { approver: ALICE, parentGrantId: parent.id }),
        "invalid_state",
        `Child scope does not narrow parent grant ${parent.id}`,
      ],
      [
        "approval over a lapsed chain",
        () => auth.approve(quorum.id, { approver: HOST, rootAuthority: true }),
        "invalid_state",
        "Existing parent grant chain is no longer active or delegable",
      ],
      [
        "child wider than the parent",
        () => auth.grant({ ...child, scope: spendScope(5000) }),
        "invalid_state",
        `Child scope does not narrow parent grant ${parent.id}`,
      ],
      [
        "child without expiry",
        () => auth.grant({ ...child, expiresAt: undefined }),
        "invalid_state",
        `Child expiresAt exceeds parent grant ${parent.id}`,
      ],
      [
        "child expiring after the parent",
        () => auth.grant({ ...child, expiresAt: clock.now() + 120_000 }),
        "invalid_state",
        `Child expiresAt exceeds parent grant ${parent.id}`,
      ],
      [
        "child with more uses than the parent",
        () => auth.grant({ ...child, usesRemaining: 4 }),
        "invalid_state",
        `Child usesRemaining exceeds parent grant ${parent.id}`,
      ],
      [
        "child without a use limit",
        () => auth.grant({ ...child, usesRemaining: undefined }),
        "invalid_state",
        `Child usesRemaining exceeds parent grant ${parent.id}`,
      ],
      [
        "child in another session",
        () => auth.grant({ ...child, sessionId: "s2" }),
        "invalid_state",
        "Parent grant chain is missing, inactive, expired, non-delegable, or cyclic",
      ],
      [
        "child from a non-holder",
        () => auth.grant({ ...child, issuer: CAROL }),
        "invalid_state",
        `Issuer does not hold parent grant ${parent.id}`,
      ],
      [
        "child of a non-delegable grant",
        () => auth.grant({ ...child, parentIds: [notDelegable.id] }),
        "invalid_state",
        "Parent grant chain is missing, inactive, expired, non-delegable, or cyclic",
      ],
      [
        "child of an unknown grant",
        () => auth.grant({ ...child, parentIds: [nope] }),
        "invalid_state",
        "Parent grant chain is missing, inactive, expired, non-delegable, or cyclic",
      ],
      [
        "reissue with other bounds",
        () => auth.grant({ ...keyed, usesRemaining: 1 }),
        "invalid_state",
        "Issuance key k already issued a grant with different bounds",
      ],
      [
        "rebound invocation",
        () =>
          auth.request({
            ...bound,
            scope: {
              action: "tool.run",
              target: { kind: "exact", value: "z" },
            },
          }),
        "invalid_state",
        "Invocation inv-bound is already bound to a different pending grant",
      ],
      [
        "expired invocation",
        () => auth.request(stale),
        "invalid_state",
        "Pending grant for invocation inv-stale has expired",
      ],
      [
        "grant under a deny",
        () =>
          auth.grant({
            holder: exact(BOB),
            requestedBy: HOST,
            scope: {
              action: "db.drop",
              target: { kind: "exact", value: "main" },
            },
          }),
        "denied",
        "drop blocked",
      ],
      [
        "request under a deny",
        () =>
          auth.request({
            holder: exact(BOB),
            requestedBy: BOB,
            scope: { action: "db.drop", target: { kind: "any" } },
          }),
        "denied",
        "drop blocked",
      ],
      [
        "approval under a deny",
        () =>
          auth.approve(pendingDrop.id, { approver: HOST, rootAuthority: true }),
        "denied",
        "drop blocked",
      ],
    ];
    for (const [stage, attempt, code, message] of cases) {
      expect(await refusal(attempt), stage).toEqual({ code, message });
    }
    expect(
      (await auth.getGrant(pending.id))?.revision,
      "refusals changed nothing"
    ).toBe(1);
    expect(
      await auth.authorize(
        { action: "tool.stale", principal: BOB, target: "b" },
        "inv-stale"
      ),
      "expired pending invocation"
    ).toEqual({ kind: "denied", reason: "Pending grant request has expired" });
    expect(
      await auth.authorize(
        {
          action: "tool.inspect",
          attributes: { args: { path: "/tmp" } },
          principal: BOB,
          target: "x",
        },
        "inv-nested"
      ),
      "nested attributes without a digest"
    ).toEqual({
      kind: "denied",
      reason: "Non-primitive request attributes require a constraintsDigest",
    });
    expect(
      await auth.authorize(request, "inv-aborted", {
        signal: AbortSignal.abort(),
      }),
      "already aborted"
    ).toEqual({
      kind: "denied",
      reason: "Authorization signal already aborted",
    });
    const digested = await auth.authorize(
      {
        action: "tool.inspect",
        attributes: { args: { path: "/tmp" }, mode: "r" },
        constraintsDigest: "dg",
        principal: BOB,
        target: "x",
      },
      "inv-digest"
    );
    expect(
      digested.kind === "pending" ? digested.grant.scope : digested,
      "nested attributes under a digest"
    ).toEqual({
      action: "tool.inspect",
      constraints: { mode: { op: "eq", value: "r" } },
      constraintsDigest: "dg",
      target: { kind: "exact", value: "x" },
    });
    for (const [invocationId, reason, outcome] of [
      ["inv-withdrawn", "withdrawn", "withdrawn"],
      ["inv-dropped", undefined, "Grant was revoked"],
    ] as const) {
      const withdrawn = await auth.request({
        holder: exact(BOB),
        invocationId,
        requestedBy: BOB,
        scope: { action: "tool.withdrawn", target: { kind: "any" } },
      });
      await auth.revoke({ grantId: withdrawn.id, kind: "grant" }, reason);
      expect(
        await auth.authorize(
          { action: "tool.withdrawn", principal: BOB, target: "a" },
          invocationId
        ),
        `revoked request: ${outcome}`
      ).toEqual({ kind: "denied", reason: outcome });
    }
    expect(
      await auth.approve(pending.id, {
        approver: ALICE,
        parentGrantId: parent.id,
      }),
      "approval under a session-bound parent"
    ).toMatchObject({
      parentIds: [parent.id],
      sessionId: "s1",
      state: "active",
    });
  });

  it("defaults within() durability to host with effects and samples clock inside transactions", async () => {
    let now = 1000;
    const store = new MemoryAuthorizationStore();
    const auth = new Authorization({ clock: () => now, store });
    const events: string[] = [];
    auth.watch((event) => {
      events.push(event.type);
    });
    const afterCommits: (() => Promise<void>)[] = [];
    const baseStore = (): AuthorizationStore => ({
      commit: (write) => store.commit(write),
      getClaim: (id) => store.getClaim(id),
      getGrant: (id) => store.getGrant(id),
      getRestriction: (id) => store.getRestriction(id),
      listGrants: (q) => store.listGrants(q),
      listRestrictions: (q) => store.listRestrictions(q),
    });
    const hostBound = auth.within(baseStore(), {
      afterCommit: (fn) => {
        afterCommits.push(fn);
      },
    });
    expect(hostBound.durability, "omitted durability defaults to host").toBe(
      "host"
    );
    await hostBound.grant({
      holder: exact(BOB),
      requestedBy: ALICE,
      scope: { action: "tx.test", target: { kind: "any" } },
    });
    expect(events, "deferred until host commit").toEqual([]);
    for (const cb of afterCommits) {
      await cb();
    }
    expect(events, "emitted after host commit").toEqual(["grant.issued"]);
    expect(
      () => auth.within(store, { afterCommit: () => undefined }),
      "commit-durable store rejects CommitEffects"
    ).toThrow(AuthorizationStateError);

    const delayedAuth = new Authorization({
      clock: () => now,
      store: {
        ...baseStore(),
        transaction: async (work) => {
          now += 500;
          return await work(store);
        },
      },
    });
    const pending = await delayedAuth.request({
      holder: exact(BOB),
      requestedBy: BOB,
      scope: { action: "clock.test", target: { kind: "any" } },
    });
    const denied = await delayedAuth.deny(pending.id, {
      approver: ALICE,
      reason: "no",
    });
    expect(denied.updatedAt, "deny timestamp sampled in tx").toBe(now);
    const restriction = await delayedAuth.restrict({
      kind: "deny",
      reason: "halt",
      scope: { action: "clock.test", target: { kind: "any" } },
    });
    expect(restriction.createdAt, "restrict timestamp sampled in tx").toBe(now);
    const toRevoke = await delayedAuth.grant({
      holder: exact(BOB),
      requestedBy: ALICE,
      scope: { action: "clock.revoke", target: { kind: "any" } },
    });
    await delayedAuth.revoke({ grantId: toRevoke.id, kind: "grant" });
    expect(
      (await delayedAuth.getGrant(toRevoke.id))?.revokedAt,
      "revoke timestamp sampled in tx"
    ).toBe(now);
    const liftedAt: number[] = [];
    delayedAuth.watch((event) => {
      if (event.type === "restriction.lifted") {
        liftedAt.push(event.at);
      }
    });
    await delayedAuth.liftRestriction(restriction.id);
    expect(liftedAt, "liftRestriction timestamp sampled in tx").toEqual([now]);
  });
});
