import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import {
  Authorization,
  AuthorizationRevisionError,
  AuthorizationStateError,
  type Grant,
  grantId,
  type InvocationClaim,
  type Principal,
  type Restriction,
  restrictionId,
} from "@foundry/authorization";
import type { AuthorizationStoreWrite } from "@foundry/authorization/store";
import { SqliteAuthorizationStore } from "@foundry/authorization/store/sqlite";
import { SQLITE_D1_MAX_PARAMETERS, UNSTORABLE_TEXT } from "@foundry/lib/sqlite";
import {
  type ChildScript,
  startScript,
} from "@foundry/lib/testing/child-script";
import { describe, expect, test } from "vitest";
import { libsqlDatabases } from "./helpers/sqlite";

const memory = libsqlDatabases("memory");
const files = libsqlDatabases("file");

const HOST: Principal = { id: "host", kind: "host" };
const AGENT: Principal = { id: "agent-1", kind: "agent" };

const UNSTORABLE: [string, (plain: string) => string][] = [
  ["U+0000", (plain) => `${plain}\u0000tail`],
  ["a lone high surrogate", (plain) => `${plain}\uD800`],
  ["a lone low surrogate", (plain) => `\uDC00${plain}`],
];

function grantRecord(id: string, overrides: Partial<Grant> = {}): Grant {
  return {
    approvals: [],
    canDelegate: false,
    createdAt: 1000,
    holder: { kind: "exact", principal: AGENT },
    id: grantId(id),
    parentIds: [],
    requestedBy: HOST,
    requiredApprovals: 1,
    revision: 1,
    scope: { action: "tool.call", target: { kind: "any" } },
    state: "active",
    updatedAt: 1000,
    ...overrides,
  };
}

function restrictionRecord(
  id: string,
  overrides: Partial<Restriction> = {}
): Restriction {
  return {
    createdAt: 1000,
    id: restrictionId(id),
    kind: "deny",
    reason: "blocked",
    revision: 1,
    scope: { action: "tool.call", target: { kind: "any" } },
    updatedAt: 1000,
    ...overrides,
  };
}

function claimRecord(
  invocationId: string,
  overrides: Partial<InvocationClaim> = {}
): InvocationClaim {
  return {
    claimedAt: 1000,
    grantId: grantId("kept"),
    invocationId,
    ...overrides,
  };
}

async function snapshot(store: SqliteAuthorizationStore) {
  return {
    claim: await store.getClaim("inv-kept"),
    grants: await store.listGrants(),
    restrictions: await store.listRestrictions(),
  };
}

describe("SqliteAuthorizationStore", () => {
  test("refuses an empty scope, and commit durability over a host transaction", async () => {
    const database = await memory.open();
    expect(() => new SqliteAuthorizationStore({ database, scope: "" })).toThrow(
      RangeError
    );
    await database.transaction((tx) => {
      expect(
        () =>
          new SqliteAuthorizationStore({
            database: tx,
            durability: "commit",
            scope: "s",
          })
      ).toThrow(RangeError);
      return Promise.resolve();
    });
    const declared = new Authorization({
      store: new SqliteAuthorizationStore({
        database,
        durability: "host",
        scope: "s",
      }),
    });
    expect(declared.durability).toBe("host");
    await expect(
      declared.grant({
        holder: { kind: "any" },
        requestedBy: HOST,
        scope: { action: "a", target: { kind: "any" } },
      })
    ).rejects.toThrow(TypeError);
  });

  test.each(UNSTORABLE)(
    "refuses, before writing anything, %s in a text field, naming it",
    async (_kind, bad) => {
      const store = new SqliteAuthorizationStore({
        database: await memory.open(),
        scope: "s",
      });
      await store.commit({
        putClaims: [claimRecord("inv-kept")],
        putGrants: [grantRecord("kept")],
        putRestrictions: [restrictionRecord("kept")],
      });
      const before = await snapshot(store);
      const kept = grantRecord("kept");
      const refusals: [AuthorizationStoreWrite, string][] = [
        [
          { putGrants: [{ ...kept, id: grantId(bad("id")) }] },
          "putGrants[0].id",
        ],
        [
          {
            putGrants: [
              kept,
              { ...kept, scope: { action: bad("a"), target: { kind: "any" } } },
            ],
          },
          "putGrants[1].scope.action",
        ],
        [
          { putGrants: [{ ...kept, sessionId: bad("s") }] },
          "putGrants[0].sessionId",
        ],
        [
          { putGrants: [{ ...kept, issuanceKey: bad("k") }] },
          "putGrants[0].issuanceKey",
        ],
        [
          { putGrants: [{ ...kept, invocationId: bad("i") }] },
          "putGrants[0].invocationId",
        ],
        [
          {
            putRestrictions: [
              restrictionRecord("r", { appliesUnder: grantId(bad("g")) }),
            ],
          },
          "putRestrictions[0].appliesUnder",
        ],
        [
          { putRestrictions: [restrictionRecord(bad("r"))] },
          "putRestrictions[0].id",
        ],
        [
          { putClaims: [claimRecord("c", { grantId: grantId(bad("g")) })] },
          "putClaims[0].grantId",
        ],
        [
          { putClaims: [claimRecord("c", { requestFingerprint: bad("f") })] },
          "putClaims[0].requestFingerprint",
        ],
        [
          { createClaims: [claimRecord(bad("c"))] },
          "createClaims[0].invocationId",
        ],
      ];
      for (const [write, field] of refusals) {
        await expect(store.commit(write), field).rejects.toThrow(
          `cannot store ${field}: ${UNSTORABLE_TEXT}`
        );
      }
      expect(await snapshot(store), "nothing written").toEqual(before);

      const auth = new Authorization({ store });
      await expect(
        auth.authorize(
          { action: "other.call", principal: AGENT, target: "x" },
          bad("inv")
        ),
        "claim under an unstorable invocation"
      ).rejects.toThrow(RangeError);
      expect(await snapshot(store), "nothing claimed").toEqual(before);
    }
  );

  test("refuses records that would not read back intact from JSON", async () => {
    const store = new SqliteAuthorizationStore({
      database: await memory.open(),
      scope: "s",
    });
    const kept = grantRecord("kept");
    const looped: Record<string, unknown> = {};
    looped.self = looped;
    const sparse: string[] = [];
    sparse[1] = "kept";
    const refusals: [string, Grant | unknown, string][] = [
      [
        "fractional time",
        { ...kept, createdAt: 1.5 },
        "putGrants[0].createdAt: 1.5 must be a safe integer other than -0",
      ],
      [
        "negative zero revision",
        { ...kept, revision: -0 },
        "putGrants[0].revision: -0 does not read back intact from JSON",
      ],
      [
        "numeric id",
        { ...kept, id: 7 },
        "putGrants[0].id: value of type number is not text",
      ],
      [
        "not-a-number",
        { ...kept, expiresAt: Number.NaN },
        "putGrants[0].expiresAt: NaN does not read back intact from JSON",
      ],
      [
        "negative zero",
        { ...kept, usesRemaining: -0 },
        "putGrants[0].usesRemaining: -0 does not read back intact from JSON",
      ],
      [
        "bigint",
        { ...kept, reason: 1n },
        "putGrants[0].reason: value of type bigint has no JSON form",
      ],
      [
        "undefined",
        { ...kept, reason: undefined },
        "putGrants[0].reason: property holding undefined",
      ],
      [
        "cycle",
        { ...kept, requestedBy: { ...HOST, attributes: looped } },
        "putGrants[0].requestedBy.attributes.self: circular structure has no JSON form",
      ],
      [
        "sparse array",
        { ...kept, parentIds: sparse },
        "putGrants[0].parentIds[0]: sparse array hole",
      ],
      [
        "date",
        { ...kept, requestedBy: { ...HOST, attributes: { at: new Date(0) } } },
        "putGrants[0].requestedBy.attributes.at: non-plain object has no JSON form",
      ],
    ];
    for (const [stage, grant, message] of refusals) {
      await expect(
        store.commit({ putGrants: [grant as Grant] }),
        stage
      ).rejects.toThrow(`SqliteAuthorizationStore cannot store ${message}`);
    }
    await expect(
      store.commit({
        putGrants: [{ ...kept, reason: (() => "x") as unknown as string }],
      }),
      "uncloneable write"
    ).rejects.toThrow();
    await expect(
      store.commit({
        createClaims: [claimRecord("twice"), claimRecord("twice")],
      }),
      "one invocation claimed twice in a write"
    ).rejects.toBeInstanceOf(AuthorizationStateError);
    expect(await store.listGrants(), "nothing written").toEqual([]);
    expect(await store.getClaim("twice"), "no claim").toBeNull();
  });

  test.each(UNSTORABLE)(
    "a read, filter, or delete by a key holding %s touches no other row",
    async (_kind, bad) => {
      const store = new SqliteAuthorizationStore({
        database: await memory.open(),
        scope: "s",
      });
      await store.commit({
        putClaims: [claimRecord("inv-kept")],
        putGrants: [
          grantRecord("kept", {
            invocationId: "inv",
            issuanceKey: "key",
            sessionId: "sess",
          }),
        ],
        putRestrictions: [restrictionRecord("kept")],
      });
      const before = await snapshot(store);
      expect(await store.getGrant(grantId(bad("kept"))), "grant").toBeNull();
      expect(
        await store.getRestriction(restrictionId(bad("kept"))),
        "restriction"
      ).toBeNull();
      expect(await store.getClaim(bad("inv-kept")), "claim").toBeNull();
      for (const query of [
        { action: bad("tool.call") },
        { sessionId: bad("sess") },
        { issuanceKey: bad("key") },
        { invocationId: bad("inv") },
      ]) {
        expect(await store.listGrants(query), JSON.stringify(query)).toEqual(
          []
        );
      }
      expect(
        await store.listRestrictions({ action: bad("tool.call") }),
        "restrictions by action"
      ).toEqual([]);
      await store.commit({
        deleteClaims: [bad("inv-kept")],
        deleteGrants: [grantId(bad("kept"))],
        deleteRestrictions: [restrictionId(bad("kept"))],
      });
      await expect(
        store.commit({ expectedGrantRevisions: { [bad("kept")]: 1 } }),
        "revision of an unstorable id"
      ).rejects.toMatchObject({ actualRevision: null });
      expect(await snapshot(store), "untouched").toEqual(before);
    }
  );

  test("answers an empty state filter with nothing and refuses an uncloneable query", async () => {
    const store = new SqliteAuthorizationStore({
      database: await memory.open(),
      scope: "s",
    });
    await store.commit({ putGrants: [grantRecord("kept")] });
    expect(await store.listGrants({ state: [] })).toEqual([]);
    await store.commit({ expectedGrantRevisions: {} });
    const nullable = grantRecord("nullable", {
      requestedBy: { ...HOST, attributes: { team: null } },
    });
    await store.commit({ putGrants: [nullable] });
    expect(await store.getGrant(nullable.id)).toEqual(nullable);
    await expect(
      store.listGrants({
        principal: {
          attributes: { f: (() => 1) as unknown as string },
          id: "a",
          kind: "agent",
        },
      })
    ).rejects.toThrow();
  });

  test("batches writes, revision checks, claims, and deletes within maxParameters (D1 100-param cap)", async () => {
    const store = new SqliteAuthorizationStore({
      database: await memory.open(),
      maxParameters: SQLITE_D1_MAX_PARAMETERS,
      scope: "d1",
    });
    const count = 150;
    const grants = Array.from({ length: count }, (_, index) =>
      grantRecord(`g-${index}`)
    );
    const restrictions = Array.from({ length: count }, (_, index) =>
      restrictionRecord(`r-${index}`)
    );
    const created = Array.from({ length: count }, (_, index) =>
      claimRecord(`c-${index}`)
    );
    const put = Array.from({ length: count }, (_, index) =>
      claimRecord(`p-${index}`)
    );
    await store.commit({
      createClaims: created,
      putClaims: put,
      putGrants: grants,
      putRestrictions: restrictions,
    });
    expect(await store.listGrants({ state: "active" })).toHaveLength(count);
    expect(await store.listRestrictions()).toHaveLength(count);
    await expect(
      store.commit({ createClaims: [created[count - 1] as InvocationClaim] })
    ).rejects.toBeInstanceOf(AuthorizationStateError);
    await store.commit({
      expectedGrantRevisions: Object.fromEntries(
        grants.map((grant) => [grant.id, 1])
      ),
      putGrants: grants.map((grant) => ({ ...grant, revision: 2 })),
    });
    await expect(
      store.commit({
        expectedGrantRevisions: Object.fromEntries(
          grants.map((grant) => [grant.id, 1])
        ),
      })
    ).rejects.toBeInstanceOf(AuthorizationRevisionError);
    await store.commit({
      deleteClaims: [...created, ...put].map((claim) => claim.invocationId),
      deleteGrants: grants.map((grant) => grant.id),
      deleteRestrictions: restrictions.map((restriction) => restriction.id),
    });
    expect(await store.listGrants()).toEqual([]);
    expect(await store.listRestrictions()).toEqual([]);
    expect(await store.getClaim("c-0")).toBeNull();
  });

  test("a file database keeps grants, restrictions, and claims for the next connection", async () => {
    const first = await files.open();
    const auth = new Authorization({
      clock: () => 1000,
      store: new SqliteAuthorizationStore({ database: first, scope: "s" }),
    });
    const granted = await auth.grant({
      holder: { kind: "exact", principal: AGENT },
      requestedBy: HOST,
      scope: { action: "file.read", target: { kind: "any" } },
      usesRemaining: 2,
    });
    const outcome = await auth.authorize(
      { action: "file.read", principal: AGENT, target: "/a" },
      "inv-file"
    );
    if (outcome.kind === "permitted") {
      outcome.permit.release();
    }
    const restriction = await auth.restrict({
      kind: "deny",
      reason: "no writes",
      scope: { action: "file.write", target: { kind: "any" } },
    });

    const reopened = new Authorization({
      clock: () => 1000,
      store: new SqliteAuthorizationStore({
        database: await files.reopen(first),
        scope: "s",
      }),
    });
    expect(await reopened.getGrant(granted.id)).toMatchObject({
      revision: 2,
      usesRemaining: 1,
    });
    expect(await reopened.getRestriction(restriction.id)).toEqual(restriction);
    expect(
      await reopened.authorize(
        { action: "file.read", principal: AGENT, target: "/a" },
        "inv-file"
      )
    ).toEqual({
      kind: "denied",
      reason: "Invocation inv-file has already been claimed",
    });
  });

  test("serializes savepoints across stores sharing one host transaction", async () => {
    const database = await files.open();

    await database.transaction(async (tx) => {
      const first = new SqliteAuthorizationStore({ database: tx, scope: "s" });
      const second = new SqliteAuthorizationStore({ database: tx, scope: "s" });
      const [left, right] = await Promise.allSettled([
        first.transaction(async (view) => {
          await view.commit({
            putRestrictions: [restrictionRecord("dropped")],
          });
          expect(
            await view.getRestriction(restrictionId("dropped"))
          ).not.toBeNull();
          expect(await view.getRestriction(restrictionId("kept"))).toBeNull();
          throw new Error("savepoint failed");
        }),
        second.commit({
          putRestrictions: [restrictionRecord("kept", { reason: "survives" })],
        }),
      ]);
      expect(left.status).toBe("rejected");
      expect(right.status).toBe("fulfilled");
    });

    const verify = new SqliteAuthorizationStore({ database, scope: "s" });
    expect(await verify.getRestriction(restrictionId("dropped"))).toBeNull();
    expect((await verify.getRestriction(restrictionId("kept")))?.reason).toBe(
      "survives"
    );
  });

  test("a one-shot grant is claimed once across two processes", async () => {
    const database = files.connect(await files.open(), { busyTimeout: 5000 });
    const store = new SqliteAuthorizationStore({ database, scope: "s" });
    const auth = new Authorization({ store });
    const oneShot = await auth.grant({
      holder: { kind: "exact", principal: AGENT },
      requestedBy: HOST,
      scope: {
        action: "payment.send",
        target: { kind: "exact", value: "tx-1" },
      },
      usesRemaining: 1,
    });
    let racer: ChildScript | undefined;
    try {
      racer = await startScript(CLAIM_RACER, [
        pathToFileURL(createRequire(import.meta.url).resolve("@libsql/client"))
          .href,
        `file:${files.path(database)}`,
        oneShot.id,
      ]);
      expect(await racer.line()).toBe("locked");
      const outcome = await auth.authorize(
        { action: "payment.send", principal: AGENT, target: "tx-1" },
        "inv-parent",
        { openPending: false }
      );
      expect(await racer.line()).toBe("claimed");
      await racer.exited();
      expect(outcome.kind).toBe("denied");
      expect(await auth.getGrant(oneShot.id)).toMatchObject({
        state: "exhausted",
        usesRemaining: 0,
      });
      expect(await store.getClaim("inv-child")).not.toBeNull();
      expect(await store.getClaim("inv-parent")).toBeNull();
    } finally {
      await racer?.stop();
    }
  }, 20_000);
});

const CLAIM_RACER = `const [clientPath, url, grantId] = process.argv.slice(2);
const { createClient } = await import(clientPath);
const db = createClient({ url, timeout: 10000 });
const tx = await db.transaction("write");
console.log("locked");
await new Promise((resolve) => setTimeout(resolve, 150));
const result = await tx.execute({
  sql: "SELECT state, record FROM authorization_grants WHERE scope = 's' AND id = ?",
  args: [grantId],
});
const row = result.rows[0];
const grant = JSON.parse(String(row.record));
if (row.state === "active" && grant.usesRemaining > 0) {
  const remaining = grant.usesRemaining - 1;
  grant.usesRemaining = remaining;
  grant.state = remaining === 0 ? "exhausted" : "active";
  grant.revision += 1;
  await tx.execute({
    sql: "UPDATE authorization_grants SET state = ?, revision = ?, record = ? WHERE scope = 's' AND id = ?",
    args: [grant.state, grant.revision, JSON.stringify(grant), grantId],
  });
  await tx.execute({
    sql: "INSERT INTO authorization_claims (scope, invocation_id, grant_id, claimed_at) VALUES ('s', 'inv-child', ?, 1)",
    args: [grantId],
  });
  await tx.commit();
  console.log("claimed");
} else {
  await tx.commit();
  console.log("exhausted");
}
db.close();
`;
