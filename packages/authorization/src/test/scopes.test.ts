import {
  type AccessRequest,
  Authorization,
  AuthorizationValidationError,
  type ConstraintBound,
  covers,
  type JsonPrimitive,
  matchesPrincipal,
  narrows,
  type Principal,
  type PrincipalMatcher,
  type Scope,
  type ScopeMatcher,
  scopesOverlap,
} from "@foundry/authorization";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import type { JsonValue } from "@foundry/lib/json";
import { describe, expect, it } from "vitest";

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

describe("a caller checking scopes without an engine", () => {
  const on = (bound: ConstraintBound): Scope => ({
    action: "a",
    constraints: { v: bound },
    target: { kind: "any" },
  });
  const targeting = (target: ScopeMatcher): Scope => ({ action: "a", target });
  const digest = (constraintsDigest: string): Scope => ({
    action: "a",
    constraintsDigest,
    target: { kind: "any" },
  });
  const asking = (
    value?: JsonValue,
    overrides: Partial<AccessRequest> = {}
  ): AccessRequest => ({
    action: "a",
    ...(value === undefined ? {} : { attributes: { v: value } }),
    principal: AGENT,
    target: "t",
    ...overrides,
  });
  const eq = (value: JsonPrimitive): ConstraintBound => ({ op: "eq", value });
  const oneOf = (...values: JsonPrimitive[]): ConstraintBound => ({
    op: "in",
    values,
  });
  const range = (min?: number, max?: number): ConstraintBound => ({
    op: "range",
    ...(min === undefined ? {} : { min }),
    ...(max === undefined ? {} : { max }),
  });
  const prefix = (value: string): ConstraintBound => ({ op: "prefix", value });
  const domain = (value: string): ConstraintBound => ({
    op: "domainSuffix",
    value,
  });
  const command = (value: string): ConstraintBound => ({
    op: "commandPrefix",
    value,
  });
  const INF = Number.POSITIVE_INFINITY;

  it("matches principals, covers requests, and orders scopes", () => {
    const unversioned: Principal = { id: "mod-a", kind: "module" };
    const onTeam: PrincipalMatcher = {
      attributes: { team: { op: "eq", value: "eng" } },
      kind: "match",
      principalKind: "agent",
    };
    const principals: [
      string,
      PrincipalMatcher,
      Principal,
      boolean,
      boolean,
    ][] = [
      ["any", { kind: "any" }, AGENT, true, true],
      ["exact, no version", exact(AGENT), AGENT, true, true],
      ["exact version", { kind: "exact", principal: AGENT }, AGENT, true, true],
      [
        "other version",
        { kind: "exact", principal: { ...AGENT, version: "2.0.0" } },
        AGENT,
        false,
        false,
      ],
      ["other id", exact(WORKER), AGENT, false, false],
      [
        "version, unversioned",
        { kind: "exact", principal: MODULE },
        unversioned,
        false,
        true,
      ],
      ["attributes", onTeam, AGENT, true, true],
      ["missing attributes", onTeam, WORKER, false, true],
      [
        "other kind",
        { kind: "match", principalKind: "user" },
        AGENT,
        false,
        false,
      ],
    ];
    for (const [stage, matcher, principal, allow, restrictive] of principals) {
      expect(
        [
          matchesPrincipal(matcher, principal),
          matchesPrincipal(matcher, principal, "restrictive"),
        ],
        `principal: ${stage}`
      ).toEqual([allow, restrictive]);
    }

    const scopes: [string, Scope, AccessRequest, boolean, boolean][] = [
      [
        "other action",
        targeting({ kind: "any" }),
        asking(undefined, { action: "b" }),
        false,
        false,
      ],
      [
        "exact target",
        targeting({ kind: "exact", value: "t" }),
        asking(),
        true,
        true,
      ],
      [
        "listed target",
        targeting({ kind: "in", values: ["s", "t"] }),
        asking(),
        true,
        true,
      ],
      [
        "unlisted target",
        targeting({ kind: "in", values: ["s"] }),
        asking(),
        false,
        false,
      ],
      [
        "digest",
        digest("d"),
        asking(undefined, { constraintsDigest: "d" }),
        true,
        true,
      ],
      ["missing digest", digest("d"), asking(), false, true],
      [
        "other digest",
        digest("d"),
        asking(undefined, { constraintsDigest: "e" }),
        false,
        false,
      ],
    ];
    for (const [stage, scope, request, allow, restrictive] of scopes) {
      expect(
        [covers(scope, request), covers(scope, request, "restrictive")],
        `covers: ${stage}`
      ).toEqual([allow, restrictive]);
    }

    const bounds: [
      string,
      ConstraintBound,
      JsonValue | undefined,
      boolean,
      boolean,
    ][] = [
      ["inside a range", range(0, 500), 250, true, true],
      ["missing", oneOf("USD"), undefined, false, true],
      ["unlisted", oneOf("USD"), "GBP", false, false],
      ["below the floor", range(10), 5, false, false],
      ["above the ceiling", range(undefined, 10), 50, false, false],
      ["text amount", range(1000), "5000", false, true],
      ["inverted range", range(5, 1), 3, false, true],
      ["endless ceiling", range(undefined, INF), 3, false, true],
      ["endless floor", range(-INF), 3, false, true],
      ["equal", eq(1000), 1000, true, true],
      ["text for a number", eq(1000), "1000", false, true],
      ["other number", eq(1000), 500, false, false],
      ["object for eq", eq(1), { n: 1 }, false, true],
      ["list for eq", eq(1), [1], false, true],
      ["not a number", eq(1), Number.NaN, false, true],
      ["null for null", eq(null), null, true, true],
      ["object for a set", oneOf(1), { n: 1 }, false, true],
      ["endless for a set", oneOf(1), INF, false, true],
      ["text for numbers", oneOf(1000, 2000), "1000", false, true],
      ["boolean for numbers", oneOf(1000), true, false, true],
      ["unlisted number", oneOf(1000), 500, false, false],
      ["empty set", oneOf(), 5, false, false],
      ["text prefix", prefix("/a/"), "/a/b", true, true],
      ["number for a prefix", prefix("/a/"), 1, false, true],
      ["apex", domain("example.com"), "example.com", true, true],
      [
        "subdomain, any case",
        domain("example.com"),
        "API.Example.COM",
        true,
        true,
      ],
      ["look-alike", domain("example.com"), "badexample.com", false, false],
      [
        "apex of a dotted suffix",
        domain(".example.com"),
        "example.com",
        false,
        false,
      ],
      [
        "under a dotted suffix",
        domain(".example.com"),
        "api.example.com",
        true,
        true,
      ],
      [
        "host with a port",
        domain("internal.corp"),
        "db.internal.corp:5432",
        false,
        true,
      ],
      [
        "host with a trailing dot",
        domain("internal.corp"),
        "db.internal.corp.",
        false,
        true,
      ],
      [
        "host with query",
        domain("example.com"),
        "evil.com?x=.example.com",
        false,
        true,
      ],
      [
        "host with fragment",
        domain("example.com"),
        "evil.com#.example.com",
        false,
        true,
      ],
      [
        "host with backslash",
        domain("example.com"),
        "evil.com\\.example.com",
        false,
        true,
      ],
      [
        "host with percent encoding",
        domain("example.com"),
        "evil%2eexample.com",
        false,
        true,
      ],
      [
        "host with control char",
        domain("example.com"),
        "api\u0000.example.com",
        false,
        true,
      ],
      ["host list", domain("internal.corp"), ["db.internal.corp"], false, true],
      ["host with a leading dot", domain("corp"), ".corp", false, true],
      ["malformed suffix", domain("a..b"), "x.a..b", false, true],
      ["empty suffix", domain(""), "x", false, true],
      [
        "command with arguments",
        command("git status"),
        "git status --short",
        true,
        true,
      ],
      [
        "command run together",
        command("git status"),
        "git statusful",
        false,
        false,
      ],
      ["number for a command", command("git"), 1, false, true],
      ["unsafe prefix", command("git;"), "git; ls", false, false],
      ["spaced rm", command("rm -rf"), "  rm  -rf /tmp/x", false, true],
      ["chained rm", command("rm -rf"), "echo ok && rm -rf /", false, true],
      ["no rm", command("rm -rf"), "git status", false, false],
      ["blank prefix", command("  "), "ls", false, true],
      ["only separators", command("rm"), ";;", false, false],
    ];
    for (const [stage, bound, value, allow, restrictive] of bounds) {
      const request = asking(value);
      expect(
        [covers(on(bound), request), covers(on(bound), request, "restrictive")],
        `covers: ${stage}`
      ).toEqual([allow, restrictive]);
    }
    expect(
      covers(on(eq("USD")), {
        ...asking(),
        attributes: { v: undefined },
      } as unknown as AccessRequest),
      "covers: attribute holding undefined"
    ).toBe(false);
    const unsafe = [
      "git status; rm -rf /",
      "git status && rm -rf /",
      "git status | cat",
      "git status > /tmp/out",
      "git status < /etc/passwd",
      "git status `whoami`",
      "git status $(whoami)",
      "git status\nrm -rf /",
      "git status\rrm -rf /",
      "git status \\n",
      " git status",
      "git  status",
      "git\tstatus",
      "git status ",
      "git status =(whoami)",
      "git status *(e:'touch /tmp/pwn':)",
      "git status *(+evil)",
      "git\u00a0status",
      "git\u0000status",
      "git\u007fstatus",
    ];
    expect(
      unsafe.filter((value) =>
        covers(on(command("git status")), asking(value))
      ),
      "covers: unsafe commands"
    ).toEqual([]);
    expect(
      ["ls *(e:'touch /tmp/pwn':)", "ls *(+evil)"].filter((value) =>
        covers(on(command("ls")), asking(value))
      ),
      "covers: zsh glob qualifiers rejected in allow mode"
    ).toEqual([]);

    const narrowBounds: [string, ConstraintBound, ConstraintBound, boolean][] =
      [
        ["tighter range", range(0, 1), range(0, 5), true],
        [
          "wider ceiling",
          range(undefined, 2000),
          range(undefined, 1000),
          false,
        ],
        ["open floor", range(undefined, 5), range(0), false],
        ["lower floor", range(-1), range(0), false],
        ["inverted child", range(5, 1), range(undefined, 10), false],
        ["range under eq", range(5, 5), eq(5), true],
        ["range under text eq", range(5, 5), eq("5"), false],
        ["eq under range", eq(3), range(undefined, 5), true],
        ["set under set", oneOf("USD"), oneOf("USD", "EUR"), true],
        ["set beyond set", oneOf("USD", "GBP"), oneOf("USD"), false],
        ["range under set", range(undefined, 1), oneOf(1), false],
        ["prefix under prefix", prefix("/a/b"), prefix("/a"), true],
        ["subdomain", domain("api.example.com"), domain("example.com"), true],
        ["look-alike", domain("badexample.com"), domain("example.com"), false],
        [
          "under a dotted suffix",
          domain("api.example.com"),
          domain(".example.com"),
          true,
        ],
        ["malformed domain", domain("a b"), domain("example.com"), false],
        ["prefix under domain", prefix("https:"), domain("example.com"), false],
        ["longer command", command("git status"), command("git"), true],
        ["command run together", command("gitignore"), command("git"), false],
        [
          "chained eq under command",
          eq("git status; rm -rf /"),
          command("git"),
          false,
        ],
        ["prefix under command", prefix("git"), command("git"), false],
      ];
    for (const [stage, child, parent, expected] of narrowBounds) {
      expect(narrows(on(child), on(parent)), `narrows: ${stage}`).toBe(
        expected
      );
    }
    const narrowScopes: [string, Scope, Scope, boolean][] = [
      [
        "other action",
        { ...targeting({ kind: "any" }), action: "b" },
        targeting({ kind: "any" }),
        false,
      ],
      [
        "any under exact",
        targeting({ kind: "any" }),
        targeting({ kind: "exact", value: "t" }),
        false,
      ],
      [
        "exact under prefix",
        targeting({ kind: "exact", value: "dept/eng" }),
        targeting({ kind: "prefix", value: "dept/" }),
        true,
      ],
      [
        "list under list",
        targeting({ kind: "in", values: ["a", "b"] }),
        targeting({ kind: "in", values: ["a", "b", "c"] }),
        true,
      ],
      [
        "list beyond list",
        targeting({ kind: "in", values: ["a", "d"] }),
        targeting({ kind: "in", values: ["a"] }),
        false,
      ],
      [
        "prefix under prefix",
        targeting({ kind: "prefix", value: "a/b/" }),
        targeting({ kind: "prefix", value: "a/" }),
        true,
      ],
      [
        "prefix under exact",
        targeting({ kind: "prefix", value: "a" }),
        targeting({ kind: "exact", value: "a" }),
        false,
      ],
      [
        "missing parent constraint",
        targeting({ kind: "any" }),
        on(range(undefined, 1)),
        false,
      ],
      [
        "extra child constraint",
        {
          ...on(range(undefined, 1)),
          constraints: { v: range(undefined, 1), w: eq("x") },
        },
        on(range(undefined, 5)),
        true,
      ],
      ["digest under none", digest("d"), targeting({ kind: "any" }), true],
      ["none under digest", targeting({ kind: "any" }), digest("d"), false],
      ["same digest", digest("d"), digest("d"), true],
      ["other digest", digest("e"), digest("d"), false],
    ];
    for (const [stage, child, parent, expected] of narrowScopes) {
      expect(narrows(child, parent), `narrows: ${stage}`).toBe(expected);
    }
    expect(
      narrows(digest("narrow"), digest("wide"), {
        isNarrowerDigest: (parent, child) =>
          parent === "wide" && child === "narrow",
      }),
      "narrows: digest proven narrower"
    ).toBe(true);

    const protoKey = ["__", "proto", "__"].join("");
    const protoConstraints = Object.create(null) as Record<
      string,
      { readonly op: "eq"; readonly value: string }
    >;
    Object.defineProperty(protoConstraints, protoKey, {
      configurable: true,
      enumerable: true,
      value: { op: "eq", value: "safe" },
      writable: true,
    });
    expect(
      scopesOverlap(
        {
          action: "proto.test",
          constraints: protoConstraints,
          target: { kind: "any" },
        },
        {
          action: "proto.test",
          constraints: protoConstraints,
          target: { kind: "any" },
        }
      ),
      "__proto__ constraint key overlaps without mutating Object.prototype"
    ).toBe(true);
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
  });

  it("rejects malformed scope bounds and non-finite request attributes", async () => {
    const auth = new Authorization({ store: new MemoryAuthorizationStore() });
    const user: Principal = { id: "user-1", kind: "user" };
    expect(
      await auth.authorize(
        {
          action: "tool.calc",
          attributes: { amount: Number.NaN },
          principal: AGENT,
          target: "calc",
        },
        "inv-nan"
      ),
      "NaN attribute requires digest"
    ).toEqual({
      kind: "denied",
      reason: "Non-primitive request attributes require a constraintsDigest",
    });

    const malformedScopes: readonly [string, Scope][] = [
      [
        "inverted range",
        {
          action: "tool.call",
          constraints: { amount: { max: 1, min: 5, op: "range" } },
          target: { kind: "any" },
        },
      ],
      [
        "invalid domainSuffix",
        {
          action: "web.fetch",
          constraints: { host: { op: "domainSuffix", value: "a?b.com" } },
          target: { kind: "any" },
        },
      ],
      [
        "unsafe commandPrefix in allow grant",
        {
          action: "tool.call",
          constraints: { command: { op: "commandPrefix", value: "git =(id)" } },
          target: { kind: "any" },
        },
      ],
      [
        "zsh glob qualifier commandPrefix in allow grant",
        {
          action: "tool.call",
          constraints: {
            command: { op: "commandPrefix", value: "ls *(+evil)" },
          },
          target: { kind: "any" },
        },
      ],
    ];
    for (const [label, scope] of malformedScopes) {
      await expect(
        auth.grant({ holder: exact(AGENT), requestedBy: user, scope }),
        label
      ).rejects.toBeInstanceOf(AuthorizationValidationError);
    }
  });
});
