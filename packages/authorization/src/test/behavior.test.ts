import {
  type AccessRequest,
  Authorization,
  AuthorizationDeniedError,
  AuthorizationRevisionError,
  AuthorizationStateError,
  AuthorizationValidationError,
  type Grant,
  grantId,
  Permit,
  type Principal,
  type PrincipalMatcher,
  restrictionId,
  withPermit,
} from "@foundry/authorization";
import type { AuthorizationStore } from "@foundry/authorization/store";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import { SqliteAuthorizationStore } from "@foundry/authorization/store/sqlite";
import { canonicalizeJson } from "@foundry/lib/json";
import { describe, expect, it } from "vitest";
import { libsqlDatabases } from "./helpers/sqlite";

const sqlite = libsqlDatabases("memory");

const stores: readonly (readonly [
  string,
  () => Promise<AuthorizationStore>,
])[] = [
  ["memory", () => Promise.resolve(new MemoryAuthorizationStore())],
  [
    "sqlite",
    async () =>
      new SqliteAuthorizationStore({
        database: await sqlite.open(),
        scope: "authz",
      }),
  ],
];

const HOST: Principal = { id: "host", kind: "host" };
const USER: Principal = { id: "user-1", kind: "user" };
const AGENT: Principal = { id: "agent-1", kind: "agent" };

const SHA256_HEX = /^[0-9a-f]{64}$/;

const REQUEST: AccessRequest = {
  action: "tool.call",
  attributes: { apiKey: "super-secret-token" },
  principal: AGENT,
  target: "deploy",
};

const toolScope = {
  action: "tool.call",
  target: { kind: "exact", value: "deploy" },
} as const;

const exact = (principal: Principal): PrincipalMatcher => ({
  kind: "exact",
  principal,
});

function delegating(
  backing: AuthorizationStore,
  overrides: Partial<AuthorizationStore> = {}
): AuthorizationStore {
  return {
    commit: (write) => backing.commit(write),
    durability: backing.durability,
    getClaim: (id) => backing.getClaim(id),
    getGrant: (id) => backing.getGrant(id),
    getRestriction: (id) => backing.getRestriction(id),
    listGrants: (query) => backing.listGrants(query),
    listRestrictions: (query) => backing.listRestrictions(query),
    ...overrides,
  };
}

function storedGrant(id: string, overrides: Partial<Grant> = {}): Grant {
  return {
    approvals: [],
    canDelegate: false,
    createdAt: 1000,
    holder: exact(AGENT),
    id: grantId(id),
    parentIds: [],
    requestedBy: HOST,
    requiredApprovals: 1,
    revision: 1,
    scope: toolScope,
    state: "active",
    updatedAt: 1000,
    ...overrides,
  };
}

async function release(
  outcome: Awaited<ReturnType<Authorization["authorize"]>>
) {
  if (outcome.kind === "permitted") {
    outcome.permit.release();
  }
  return outcome.kind;
}

describe("invocation claims and replays", () => {
  it("fingerprint the request with SHA-256 and never store its plaintext", async () => {
    const store = new MemoryAuthorizationStore();
    const auth = new Authorization({ clock: () => 1000, store });
    await auth.grant({
      holder: exact(AGENT),
      requestedBy: USER,
      scope: toolScope,
      usesRemaining: 1,
    });

    expect(await release(await auth.authorize(REQUEST, "inv-hash"))).toBe(
      "permitted"
    );
    const claim = await store.getClaim("inv-hash");
    expect(claim?.requestFingerprint).toMatch(SHA256_HEX);
    expect(claim?.requestFingerprint).not.toContain("super-secret-token");
    expect(
      await release(
        await auth.authorize(REQUEST, "inv-hash", { idempotent: true })
      )
    ).toBe("permitted");
  });

  it("treat nested undefined properties as absent when replaying", async () => {
    const auth = new Authorization({
      clock: () => 1000,
      store: new MemoryAuthorizationStore(),
    });
    await auth.grant({
      holder: { kind: "any" },
      requestedBy: USER,
      scope: toolScope,
    });
    const withUndefined = {
      ...REQUEST,
      attributes: {
        items: [{ keep: 1, omit: undefined }],
        nested: { deep: { a: "ok", b: undefined }, dropped: undefined },
        topDropped: undefined,
      },
      principal: {
        ...AGENT,
        attributes: { meta: { region: "us", unused: undefined } },
      },
    } as unknown as AccessRequest;
    const without: AccessRequest = {
      ...REQUEST,
      attributes: { items: [{ keep: 1 }], nested: { deep: { a: "ok" } } },
      principal: { ...AGENT, attributes: { meta: { region: "us" } } },
    };

    expect(await release(await auth.authorize(withUndefined, "inv-u"))).toBe(
      "permitted"
    );
    expect(
      await release(
        await auth.authorize(without, "inv-u", { idempotent: true })
      )
    ).toBe("permitted");
  });

  it("accept a plaintext canonical JSON fingerprint written by an older version", async () => {
    const store = new MemoryAuthorizationStore();
    const auth = new Authorization({ clock: () => 1000, store });
    const issued = await auth.grant({
      holder: exact(AGENT),
      requestedBy: USER,
      scope: toolScope,
    });
    await store.commit({
      putClaims: [
        {
          claimedAt: 1000,
          grantId: issued.id,
          invocationId: "inv-legacy",
          requestFingerprint: canonicalizeJson({
            action: REQUEST.action,
            attributes: REQUEST.attributes,
            constraintsDigest: null,
            principal: {
              attributes: null,
              id: AGENT.id,
              kind: AGENT.kind,
              version: null,
            },
            sessionId: null,
            target: REQUEST.target,
          }),
        },
      ],
    });

    expect(
      await release(
        await auth.authorize(REQUEST, "inv-legacy", { idempotent: true })
      )
    ).toBe("permitted");
  });

  it("claim a request with no canonical form without a fingerprint, so it never replays", async () => {
    const store = new MemoryAuthorizationStore();
    const auth = new Authorization({ clock: () => 1000, store });
    await auth.grant({
      holder: { kind: "any" },
      requestedBy: USER,
      scope: toolScope,
    });
    const cyclic: Record<string, unknown> = { name: "loop" };
    cyclic.self = cyclic;
    const attributes: [string, unknown][] = [
      ["a non-finite number", { amount: Number.NaN }],
      ["a cycle", { node: cyclic }],
      ["a date", { at: new Date(0) }],
    ];
    for (const [kind, value] of attributes) {
      const request = {
        ...REQUEST,
        attributes: value,
      } as unknown as AccessRequest;
      const invocationId = `inv-${kind}`;
      expect(
        await release(await auth.authorize(request, invocationId)),
        `${kind}: claimed`
      ).toBe("permitted");
      expect(
        (await store.getClaim(invocationId))?.requestFingerprint,
        `${kind}: no fingerprint`
      ).toBeUndefined();
      expect(
        await auth.authorize(request, invocationId, { idempotent: true }),
        `${kind}: replay`
      ).toEqual({
        kind: "denied",
        reason: `Invocation ${invocationId} was claimed for a different request`,
      });
    }
    expect(await release(await auth.authorize(REQUEST, "inv-plain"))).toBe(
      "permitted"
    );
    expect(
      await auth.authorize(
        { ...REQUEST, attributes: { amount: Number.NaN } },
        "inv-plain",
        { idempotent: true }
      ),
      "replay of a plain claim with no canonical form"
    ).toEqual({
      kind: "denied",
      reason: "Invocation inv-plain was claimed for a different request",
    });
  });

  it("keep a __proto__ attribute as an own constraint of the pending scope", async () => {
    const auth = new Authorization({ store: new MemoryAuthorizationStore() });
    const attributes = JSON.parse('{"__proto__":"evil"}') as Record<
      string,
      string
    >;
    const request: AccessRequest = {
      action: "proto.test",
      attributes,
      principal: AGENT,
      target: "x",
    };
    const pending = await auth.authorize(request, "inv-proto");
    if (pending.kind !== "pending") {
      throw new Error(`expected pending, got ${pending.kind}`);
    }
    expect(
      Object.hasOwn(pending.grant.scope.constraints ?? {}, "__proto__")
    ).toBe(true);
    await auth.approve(pending.grant.id, {
      approver: HOST,
      rootAuthority: true,
    });
    expect(
      (
        await auth.check({
          ...request,
          attributes: undefined,
          invocationId: "inv-proto",
        })
      ).kind
    ).toBe("ask");
    expect(
      (await auth.check({ ...request, invocationId: "inv-proto" })).kind
    ).toBe("allow");
  });

  it("bind an approved pending grant to its own invocation", async () => {
    const auth = new Authorization({ store: new MemoryAuthorizationStore() });
    const request: AccessRequest = {
      action: "tool.run",
      principal: AGENT,
      target: "bash",
    };
    const pending = await auth.authorize(request, "inv-A");
    if (pending.kind !== "pending") {
      throw new Error(`expected pending, got ${pending.kind}`);
    }
    await auth.approve(pending.grant.id, {
      approver: HOST,
      rootAuthority: true,
      usesRemaining: 1,
    });
    expect(
      (await auth.authorize(request, "inv-B", { openPending: false })).kind
    ).toBe("denied");
    expect(await release(await auth.authorize(request, "inv-A"))).toBe(
      "permitted"
    );
  });
});

describe("races and timing inside authorize", () => {
  it("abort a claim when its reusable grant or an ancestor is revoked before the claim commits", async () => {
    const backing = new MemoryAuthorizationStore();
    const admin = new Authorization({ clock: () => 1000, store: backing });
    const parent = await admin.grant({
      canDelegate: true,
      holder: exact(USER),
      requestedBy: USER,
      scope: { action: "tool.call", target: { kind: "any" } },
    });
    await admin.grant({
      holder: exact(AGENT),
      parentIds: [parent.id],
      requestedBy: USER,
      scope: toolScope,
    });
    let beforeClaim: (() => Promise<unknown>) | undefined;
    const racing = new Authorization({
      clock: () => 1000,
      store: delegating(backing, {
        async commit(write) {
          const hook = beforeClaim;
          if ((write.createClaims?.length ?? 0) > 0 && hook !== undefined) {
            beforeClaim = undefined;
            await hook();
          }
          await backing.commit(write);
        },
      }),
    });

    beforeClaim = () =>
      admin.revoke({ grantId: parent.id, kind: "grant" }, "ancestor revoked");
    await expect(
      racing.authorize(REQUEST, "inv-ancestor")
    ).rejects.toBeInstanceOf(AuthorizationRevisionError);
    expect(await backing.getClaim("inv-ancestor")).toBeNull();

    const direct = await admin.grant({
      holder: exact(AGENT),
      requestedBy: USER,
      scope: toolScope,
    });
    beforeClaim = () =>
      admin.revoke({ grantId: direct.id, kind: "grant" }, "direct revoked");
    await expect(
      racing.authorize(REQUEST, "inv-direct")
    ).rejects.toBeInstanceOf(AuthorizationRevisionError);
    expect(await backing.getClaim("inv-direct")).toBeNull();
  });

  it("keep the revision check for a grant whose id is __proto__", async () => {
    const backing = new MemoryAuthorizationStore();
    const admin = new Authorization({ clock: () => 1000, store: backing });
    const protoId = grantId("__proto__");
    await admin.grant({
      holder: exact(AGENT),
      id: protoId,
      requestedBy: USER,
      scope: toolScope,
    });
    let raced = false;
    const racing = new Authorization({
      clock: () => 1000,
      store: delegating(backing, {
        async commit(write) {
          if (!raced && write.expectedGrantRevisions !== undefined) {
            raced = true;
            await admin.revoke({ grantId: protoId, kind: "grant" });
          }
          await backing.commit(write);
        },
      }),
    });
    await expect(racing.authorize(REQUEST, "inv-proto")).rejects.toBeInstanceOf(
      AuthorizationRevisionError
    );
  });

  it("read the clock after loading, so a grant that expires during the read is not used", async () => {
    let now = 100;
    const backing = new MemoryAuthorizationStore();
    let advanceOnList = 0;
    const auth = new Authorization({
      clock: () => now,
      store: delegating(backing, {
        async listGrants(query) {
          const result = await backing.listGrants(query);
          now += advanceOnList;
          advanceOnList = 0;
          return result;
        },
      }),
    });
    await auth.grant({
      expiresAt: 105,
      holder: exact(AGENT),
      requestedBy: HOST,
      scope: { action: "file.read", target: { kind: "exact", value: "/exp" } },
    });
    const request: AccessRequest = {
      action: "file.read",
      principal: AGENT,
      target: "/exp",
    };
    advanceOnList = 10;
    expect((await auth.check(request)).kind).toBe("ask");
    expect(
      (await auth.authorize(request, "inv-exp", { openPending: false })).kind
    ).toBe("denied");
  });

  it("snapshot the request, so mutating it after authorize changes nothing", async () => {
    const auth = new Authorization({ store: new MemoryAuthorizationStore() });
    await auth.grant({
      holder: exact(AGENT),
      requestedBy: HOST,
      scope: { action: "db.query", target: { kind: "any" } },
    });
    const attributes: Record<string, string> = { department: "eng" };
    const outcome = await auth.authorize(
      { action: "db.query", attributes, principal: AGENT, target: "main" },
      "inv-snap"
    );
    if (outcome.kind !== "permitted") {
      throw new Error(`expected permitted, got ${outcome.kind}`);
    }
    attributes.department = "ops";
    await auth.restrict({
      kind: "deny",
      reason: "eng blocked",
      scope: {
        action: "db.query",
        constraints: { department: { op: "eq", value: "eng" } },
        target: { kind: "any" },
      },
    });
    expect(outcome.permit.signal.aborted).toBe(true);
    outcome.permit.release();
  });

  it("hand back an aborted permit when the caller aborts mid-authorize, and withPermit runs no work", async () => {
    const backing = new MemoryAuthorizationStore();
    await new Authorization({ store: backing }).grant({
      holder: exact(AGENT),
      requestedBy: HOST,
      scope: { action: "work.run", target: { kind: "exact", value: "job" } },
    });
    const controller = new AbortController();
    const auth = new Authorization({
      store: delegating(backing, {
        async listGrants(query) {
          const result = await backing.listGrants(query);
          controller.abort(new Error("cancelled mid-authorize"));
          return result;
        },
      }),
    });
    let worked = false;
    await expect(
      withPermit(
        auth,
        { action: "work.run", principal: AGENT, target: "job" },
        "inv-abort",
        () => {
          worked = true;
          return Promise.resolve();
        },
        { signal: controller.signal }
      )
    ).rejects.toThrow("cancelled mid-authorize");
    expect(worked).toBe(false);
  });

  it("abort a permit for a deny that arrived while it was being issued", async () => {
    const backing = new MemoryAuthorizationStore();
    let beforeClaim: (() => Promise<unknown>) | undefined;
    const auth = new Authorization({
      store: delegating(backing, {
        async commit(write) {
          const hook = beforeClaim;
          if ((write.createClaims?.length ?? 0) > 0 && hook !== undefined) {
            beforeClaim = undefined;
            await hook();
          }
          await backing.commit(write);
        },
      }),
    });
    await auth.grant({
      holder: exact(AGENT),
      requestedBy: HOST,
      scope: { action: "net.call", target: { kind: "any" } },
    });
    const elsewhere = auth.within(new MemoryAuthorizationStore());
    const deny = (reason: string) =>
      elsewhere.restrict({
        kind: "deny",
        reason,
        scope: { action: "net.call", target: { kind: "any" } },
      });
    beforeClaim = async () => {
      await deny("first outage");
      await deny("second outage");
    };
    const outcome = await auth.authorize(
      { action: "net.call", principal: AGENT, target: "api" },
      "inv-late"
    );
    if (outcome.kind !== "permitted") {
      throw new Error(`expected permitted, got ${outcome.kind}`);
    }
    expect(outcome.permit.signal.aborted).toBe(true);
    expect(outcome.permit.signal.reason).toMatchObject({
      reason: "first outage",
    });
    expect(outcome.permit.signal.reason).toBeInstanceOf(
      AuthorizationDeniedError
    );
    outcome.permit.release();
  });
});

describe("limits that hold across delegation", () => {
  it("spend a finite parent once across all its children", async () => {
    const auth = new Authorization({ store: new MemoryAuthorizationStore() });
    const manager: Principal = { id: "carol", kind: "employee" };
    const parent = await auth.grant({
      canDelegate: true,
      holder: exact(manager),
      requestedBy: HOST,
      scope: { action: "deploy.run", target: { kind: "any" } },
      usesRemaining: 1,
    });
    for (let index = 0; index < 2; index += 1) {
      await auth.grant({
        holder: exact(AGENT),
        issuer: manager,
        parentIds: [parent.id],
        requestedBy: manager,
        scope: {
          action: "deploy.run",
          target: { kind: "exact", value: "api" },
        },
        usesRemaining: 1,
      });
    }
    const request: AccessRequest = {
      action: "deploy.run",
      principal: AGENT,
      target: "api",
    };
    expect(
      await release(
        await auth.authorize(request, "inv-1", { openPending: false })
      )
    ).toBe("permitted");
    expect((await auth.getGrant(parent.id))?.state).toBe("exhausted");
    expect(
      await release(
        await auth.authorize(request, "inv-1", { idempotent: true })
      ),
      "replay under an exhausted parent"
    ).toBe("permitted");
    expect(
      (await auth.authorize(request, "inv-2", { openPending: false })).kind
    ).toBe("denied");
  });

  it("walk a chain through a shared root once, and stop it when the root goes", async () => {
    const auth = new Authorization({ store: new MemoryAuthorizationStore() });
    const scope = { action: "report.read", target: { kind: "any" } } as const;
    const root = await auth.grant({
      canDelegate: true,
      holder: exact(USER),
      requestedBy: HOST,
      scope,
    });
    const left = await auth.grant({
      canDelegate: true,
      holder: exact(USER),
      parentIds: [root.id],
      requestedBy: USER,
      scope,
    });
    const right = await auth.grant({
      canDelegate: true,
      holder: exact(USER),
      parentIds: [root.id],
      requestedBy: USER,
      scope,
    });
    const leaf = await auth.grant({
      holder: exact(AGENT),
      parentIds: [left.id, right.id],
      requestedBy: USER,
      scope,
    });
    const request: AccessRequest = {
      action: "report.read",
      principal: AGENT,
      target: "q4",
    };
    expect(await auth.check(request)).toEqual({
      grantId: leaf.id,
      grantPath: [leaf.id, left.id, root.id, right.id],
      kind: "allow",
    });
    const shortcut = await auth.grant({
      holder: exact(AGENT),
      parentIds: [left.id, root.id],
      requestedBy: USER,
      scope,
    });
    expect(shortcut.parentIds).toEqual([left.id, root.id]);
    const live = await auth.authorize(request, "inv-leaf");
    if (live.kind !== "permitted") {
      throw new Error(`expected permitted, got ${live.kind}`);
    }
    await auth.revoke({ grantId: root.id, kind: "grant" }, "root withdrawn");
    expect(live.permit.signal.aborted, "live leaf permit").toBe(true);
    expect(live.permit.signal.reason).toMatchObject({
      reason: "root withdrawn",
    });
    live.permit.release();
    expect((await auth.check(request)).kind).toBe("ask");
  });

  it("make a quorum approved under two parents depend on both", async () => {
    const auth = new Authorization({ store: new MemoryAuthorizationStore() });
    const scope = { action: "expense.spend", target: { kind: "any" } } as const;
    const managers: Principal[] = [
      { id: "mgr-a", kind: "user" },
      { id: "mgr-b", kind: "user" },
    ];
    const [first, second] = await Promise.all(
      managers.map((manager) =>
        auth.grant({
          canDelegate: true,
          holder: exact(manager),
          requestedBy: HOST,
          scope,
        })
      )
    );
    if (first === undefined || second === undefined) {
      throw new Error("expected two parent grants");
    }
    const quorum = await auth.request({
      holder: exact(AGENT),
      requestedBy: AGENT,
      requiredApprovals: 2,
      scope: {
        action: "expense.spend",
        target: { kind: "exact", value: "hw" },
      },
    });
    await auth.approve(quorum.id, {
      approver: managers[0] as Principal,
      parentGrantId: first.id,
    });
    const approved = await auth.approve(quorum.id, {
      approver: managers[1] as Principal,
      parentGrantId: second.id,
    });
    expect(approved).toMatchObject({
      parentIds: [first.id, second.id],
      state: "active",
    });
    const request: AccessRequest = {
      action: "expense.spend",
      principal: AGENT,
      target: "hw",
    };
    expect((await auth.check(request)).kind).toBe("allow");
    await auth.revoke({ grantId: second.id, kind: "grant" });
    expect((await auth.check(request)).kind).toBe("ask");
  });

  it("lend a parent bound to one invocation only to that invocation", async () => {
    const store = new MemoryAuthorizationStore();
    const auth = new Authorization({ store });
    const parent = storedGrant("bound-parent", {
      canDelegate: true,
      holder: exact(USER),
      invocationId: "inv-own",
      scope: { action: "tool.call", target: { kind: "any" } },
    });
    const child = storedGrant("child", { parentIds: [parent.id] });
    await store.commit({ putGrants: [parent, child] });
    const request = { ...REQUEST, attributes: undefined };
    expect(
      (await auth.check({ ...request, invocationId: "inv-own" })).kind
    ).toBe("allow");
    expect(
      (await auth.check({ ...request, invocationId: "inv-other" })).kind
    ).toBe("ask");
  });
});

describe.each(stores)(
  "records written outside the engine on the %s store",
  (_, open) => {
    it("fail closed when a claimed grant is gone, chains loop, or uses ran out", async () => {
      const store = await open();
      const auth = new Authorization({ clock: () => 1000, store });
      const request = { ...REQUEST, attributes: undefined };
      const gone = await auth.grant({
        holder: exact(AGENT),
        requestedBy: HOST,
        scope: toolScope,
      });
      expect(await release(await auth.authorize(request, "inv-gone"))).toBe(
        "permitted"
      );
      await store.commit({ deleteGrants: [gone.id] });
      expect(
        await auth.authorize(request, "inv-gone", { idempotent: true }),
        "claimed grant deleted"
      ).toEqual({
        kind: "denied",
        reason: `Claimed grant ${gone.id} no longer exists`,
      });

      await store.commit({
        putGrants: [
          storedGrant("loop-a", {
            canDelegate: true,
            parentIds: [grantId("loop-b")],
          }),
          storedGrant("loop-b", {
            canDelegate: true,
            parentIds: [grantId("loop-a")],
          }),
          storedGrant("spent", { usesRemaining: 0 }),
          storedGrant("spent-parent", {
            canDelegate: true,
            scope: { action: "tool.call", target: { kind: "any" } },
            usesRemaining: 0,
          }),
          storedGrant("under-spent", { parentIds: [grantId("spent-parent")] }),
          storedGrant("denied-silently", {
            invocationId: "inv-silent",
            scope: { action: "tool.silent", target: { kind: "any" } },
            state: "denied",
          }),
        ],
      });
      expect(await auth.check(request), "nothing usable").toEqual({
        kind: "ask",
        reason: "No active grant covers request",
      });
      expect(
        await auth.authorize(
          { ...request, action: "tool.silent" },
          "inv-silent"
        ),
        "denied without a recorded denial"
      ).toEqual({ kind: "denied", reason: "Grant request was denied" });
    });

    it("fail closed on matchers, targets, and bounds this version does not know", async () => {
      const store = await open();
      const auth = new Authorization({ store });
      const unknown = <T>(value: unknown) => value as T;
      await store.commit({
        putGrants: [
          storedGrant("role-holder", {
            holder: unknown<PrincipalMatcher>({ kind: "role", role: "admin" }),
          }),
          storedGrant("glob-target", {
            scope: unknown<Grant["scope"]>({
              action: "tool.call",
              target: { kind: "glob", value: "*" },
            }),
          }),
          storedGrant("regex-bound", {
            scope: unknown<Grant["scope"]>({
              action: "tool.call",
              constraints: { apiKey: { op: "regex", value: ".*" } },
              target: { kind: "any" },
            }),
          }),
          storedGrant("regex-parent", {
            canDelegate: true,
            scope: unknown<Grant["scope"]>({
              action: "tool.call",
              constraints: { apiKey: { op: "regex", value: ".*" } },
              target: { kind: "any" },
            }),
          }),
        ],
      });
      expect((await auth.check(REQUEST)).kind, "unknown shapes").toBe("ask");
      await expect(
        auth.grant({
          holder: exact(AGENT),
          parentIds: [grantId("regex-parent")],
          requestedBy: AGENT,
          scope: {
            action: "tool.call",
            constraints: { apiKey: { op: "prefix", value: "super" } },
            target: { kind: "any" },
          },
        }),
        "child of an unknown bound"
      ).rejects.toBeInstanceOf(AuthorizationStateError);
    });

    it("guard revisions and claims, and delete grants and claims, in one commit", async () => {
      const store = await open();
      const auth = new Authorization({ clock: () => 1000, store });
      const issued = await auth.grant({
        holder: exact(AGENT),
        id: grantId("grt_cas"),
        requestedBy: USER,
        scope: toolScope,
      });
      await expect(
        store.commit({
          expectedGrantRevisions: { [issued.id]: 99 },
          putGrants: [{ ...issued, revision: 100 }],
        }),
        "stale revision"
      ).rejects.toMatchObject({ actualRevision: 1, expectedRevision: 99 });
      await expect(
        store.commit({
          expectedGrantRevisions: { [grantId("grt_missing")]: 0 },
        }),
        "missing grant"
      ).rejects.toMatchObject({
        actualRevision: null,
        message:
          "Grant grt_missing revision conflict: expected 0, grant not found",
      });
      const claim = {
        claimedAt: 1000,
        grantId: issued.id,
        invocationId: "inv-cas",
      };
      await store.commit({ createClaims: [claim] });
      await expect(
        store.commit({ createClaims: [claim] }),
        "claimed twice"
      ).rejects.toBeInstanceOf(AuthorizationStateError);
      await store.commit({
        deleteClaims: ["inv-cas"],
        deleteGrants: [issued.id],
      });
      expect(await store.getClaim("inv-cas"), "claim deleted").toBeNull();
      expect(await store.getGrant(issued.id), "grant deleted").toBeNull();
    });
  }
);

describe("ids and handles", () => {
  it("refuse a generated id that collides, without overwriting the record it names", async () => {
    const auth = new Authorization({
      clock: () => 1000,
      generateId: (prefix) => `${prefix}_fixed`,
      store: new MemoryAuthorizationStore(),
    });
    const input = {
      holder: exact(AGENT),
      issuanceKey: "k1",
      requestedBy: USER,
      scope: toolScope,
    };
    const first = await auth.grant(input);
    expect((await auth.grant(input)).id, "issuance reuse").toBe(first.id);
    const { issuanceKey: _issuanceKey, ...unkeyed } = input;
    await expect(auth.grant(unkeyed)).rejects.toBeInstanceOf(
      AuthorizationValidationError
    );
    await expect(auth.request(unkeyed)).rejects.toBeInstanceOf(
      AuthorizationValidationError
    );
    await expect(
      auth.authorize(
        { action: "other.action", principal: AGENT, target: "x" },
        "inv-collide"
      )
    ).rejects.toBeInstanceOf(AuthorizationValidationError);
    await auth.restrict({ kind: "deny", reason: "r1", scope: toolScope });
    await expect(
      auth.restrict({ kind: "deny", reason: "r2", scope: toolScope })
    ).rejects.toBeInstanceOf(AuthorizationValidationError);
    expect((await auth.getGrant(first.id))?.issuanceKey).toBe("k1");
    expect(
      (await auth.getRestriction(restrictionId("rst_fixed")))?.reason
    ).toBe("r1");
  });

  it("refuse to construct a Permit outside authorize", () => {
    expect(
      () =>
        new Permit(
          Symbol("fake"),
          {
            grantId: grantId("grt_1"),
            grantPath: [],
            invocationId: "inv_1",
            issuedAt: 0,
          },
          new AbortController().signal,
          () => undefined
        )
    ).toThrow(TypeError);
  });

  it("refuse a memory transaction view used after its transaction settled", async () => {
    const store = new MemoryAuthorizationStore();
    let kept: AuthorizationStore | undefined;
    await store.transaction((view) => {
      kept = view;
      return Promise.resolve();
    });
    await expect(kept?.getGrant(grantId("g"))).rejects.toThrow(
      "used after its transaction settled"
    );
  });
});
