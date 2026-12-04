import { spawn } from "node:child_process";
import {
  compareStarts,
  groupIdTaken,
  groupMembers,
  groupState,
  isGone,
  isProcessIdentity,
  lookProcesses,
  NODE_OWNER_LIVENESS,
  nodeStartedAt,
  ownerOf,
  ownerStateOf,
  type ProcessLookup,
  processAlive,
  processState,
  procListing,
  psListing,
  psStart,
  type SeenProcess,
  sameProcess,
  thisProcess,
} from "@foundry/lib/node/process-identity";
import {
  createPortableProcess,
  neverGone,
  PORTABLE_OWNER_LIVENESS,
  portableProcess,
  startedAt,
} from "@foundry/lib/process-identity";
import { anotherStart } from "@foundry/lib/testing";
import { expect, it } from "vitest";

const AT = "ps:Sun Nov 15 08:00:00 2026";
const LATER = "ps:Sun Nov 15 09:00:00 2026";
const BOOT = "6f1c2a7e-2b9d-4c2e-9a51-0d3b7c8e9f10";
const STAT_REST =
  "1 4242 4242 0 -1 4194560 120 0 0 0 3 1 0 0 20 0 1 0 987654 1000 200";

function lookup(
  alive: boolean,
  seen: SeenProcess | "absent" | undefined
): ProcessLookup {
  return {
    alive: () => alive,
    look: (pids) =>
      seen === undefined
        ? undefined
        : new Map(
            seen === "absent" ? [] : pids.map((pid) => [pid, seen] as const)
          ),
  };
}

it("follows a real child from running to gone, and this process as itself", async () => {
  const self = thisProcess();
  expect(self, "this process").toEqual({
    pid: process.pid,
    started: nodeStartedAt(process.pid),
  });
  expect(thisProcess(), "read once").toBe(self);
  expect(typeof self.started, "a start").toBe("string");
  expect(
    [processState(self), isGone({ pid: process.pid, started: anotherStart() })],
    "itself, and an earlier process with its pid"
  ).toEqual(["running", true]);
  expect(isGone({ pid: process.pid, started: null }), "itself, no start").toBe(
    false
  );
  expect(ownerStateOf(NODE_OWNER_LIVENESS, self), "liveness").toBe("running");
  expect(NODE_OWNER_LIVENESS.identity(), "liveness identity").toBe(self);

  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  const pid = child.pid ?? 0;
  const started = nodeStartedAt(pid);
  try {
    expect(typeof started, "child start").toBe("string");
    const identity = { pid, started: started ?? null };
    expect(processAlive(pid), "alive").toBe(true);
    expect(
      [
        processState(identity),
        processState(identity),
        processState({
          pid,
          started: `${String(started).replace(" ", "  ")} `,
        }),
        processState({ pid, started: anotherStart(started) }),
        processState({ pid, started: null }),
        processState({ pid, started: "Sun Nov 15 12:00:00 2026" }),
      ],
      "running child"
    ).toEqual(["running", "running", "running", "gone", "unknown", "unknown"]);
    expect(lookProcesses([pid])?.get(pid), "listed").toEqual({
      pgid: pid,
      started,
    });
    expect(lookProcesses([]), "nothing asked").toEqual(new Map());
    expect([...(groupMembers(pid)?.keys() ?? [])], "group members").toEqual([
      pid,
    ]);
    expect(
      sameProcess(identity, { pid, started: null }),
      "same, no start"
    ).toBe(true);
    expect(
      sameProcess(identity, { pid: pid + 1, started: identity.started }),
      "other pid"
    ).toBe(false);
  } finally {
    const exited = new Promise((done) => child.once("exit", done));
    child.kill("SIGKILL");
    await exited;
  }
  expect(
    [
      processAlive(pid),
      isGone({ pid, started: started ?? null }),
      nodeStartedAt(pid),
    ],
    "after exit"
  ).toEqual([false, true, null]);
  expect(groupMembers(pid), "empty group").toEqual(new Map());
});

it("says a process is gone only on proof, running only on its start, and cannot tell otherwise", () => {
  const at = { pid: 4_200_301, started: AT };
  const cases: [string, ProcessLookup, string, string | null | undefined][] = [
    ["no signal reaches it", lookup(false, "absent"), "gone", null],
    [
      "listed exited",
      lookup(true, { exited: true, pgid: 1, started: AT }),
      "gone",
      null,
    ],
    [
      "listed with another start",
      lookup(true, { pgid: 1, started: LATER }),
      "gone",
      LATER,
    ],
    [
      "listed with its start",
      lookup(true, { pgid: 1, started: AT }),
      "running",
      AT,
    ],
    [
      "unlisted, a signal reaching it",
      lookup(true, "absent"),
      "unknown",
      undefined,
    ],
    ["the listing failed", lookup(true, undefined), "unknown", undefined],
    [
      "a start of another kind",
      lookup(true, { pgid: 1, started: `linux:${BOOT}:1` }),
      "unknown",
      `linux:${BOOT}:1`,
    ],
  ];

  expect(
    cases.map(([what, table]) => [what, processState(at, table)]),
    "states"
  ).toEqual(cases.map(([what, , state]) => [what, state]));
  expect(
    cases.map(([what, table]) => [
      what,
      processState({ ...at, pid: process.pid }, table),
    ]),
    "injected lookup when the pid matches this process"
  ).toEqual(cases.map(([what, , state]) => [what, state]));
  expect(
    cases.map(([what, table]) => [what, startedAt(at.pid, table)]),
    "starts"
  ).toEqual(cases.map(([what, , , start]) => [what, start]));
  expect(
    [
      isGone(
        { pid: 4_200_302, started: null },
        lookup(true, { pgid: 1, started: AT })
      ),
      isGone(
        { pid: 4_200_303, started: null },
        lookup(true, { exited: true, pgid: 1, started: AT })
      ),
    ],
    "no recorded start"
  ).toEqual([false, true]);
  expect(
    ownerStateOf({ identity: thisProcess, isGone: () => true }, at),
    "liveness without stateOf"
  ).toBe("gone");
  expect(
    ownerStateOf({ identity: thisProcess, isGone: () => false }, at),
    "liveness without stateOf, running"
  ).toBe("running");
});

it("reads starts from ps and /proc listings and compares only starts of one kind", () => {
  const linux = `linux:${BOOT}:987654`;
  expect(
    psListing(
      "  101   101 Ss   Sun Nov 15 08:00:00 2026  \n  102   101 Z    Sun Nov  5 08:00:01 2026\n\n"
    ),
    "ps listing"
  ).toEqual(
    new Map([
      [101, { pgid: 101, started: AT }],
      [102, { exited: true, pgid: 101, started: "ps:Sun Nov 5 08:00:01 2026" }],
    ])
  );
  expect(
    procListing(
      [4243, 4244],
      (pid) => `${String(pid)} (a (b) c) S ${STAT_REST}`,
      ` ${BOOT}\n`
    ),
    "/proc listing"
  ).toEqual(
    new Map([
      [4243, { pgid: 4242, started: linux }],
      [4244, { pgid: 4242, started: linux }],
    ])
  );
  expect(
    [
      compareStarts(linux, linux),
      compareStarts(linux, `linux:${BOOT}:987655`),
      compareStarts(linux, anotherStart(linux)),
      compareStarts(psStart("Sun Nov 15  08:00:00 2026"), AT),
      compareStarts(linux, AT),
      compareStarts("Sun Nov 15 08:00:00 2026", AT),
      compareStarts(null, linux),
    ],
    "compared"
  ).toEqual([
    "same",
    "different",
    "different",
    "same",
    "unknown",
    "unknown",
    "unknown",
  ]);
  expect(anotherStart(AT), "another ps start").not.toBe(AT);

  const leader = { pid: 4_200_500, started: AT };
  expect(
    [
      groupIdTaken(leader, { pgid: leader.pid, started: LATER }),
      groupIdTaken(leader, { pgid: leader.pid, started: AT }),
      groupIdTaken(leader, { exited: true, pgid: leader.pid, started: LATER }),
      groupIdTaken(leader, undefined),
      groupIdTaken(
        { pid: leader.pid, started: null },
        { pgid: leader.pid, started: AT }
      ),
      groupIdTaken(
        { pid: leader.pid, started: null },
        { pgid: leader.pid, started: AT },
        true
      ),
    ],
    "group id taken"
  ).toEqual([true, false, false, false, false, true]);
  expect(
    [
      groupState(undefined, false),
      groupState(undefined, true),
      groupState(new Map(), true),
      groupState(new Map([[1, { exited: true, pgid: 1, started: AT }]]), true),
      groupState(new Map([[1, { pgid: 1, started: AT }]]), true),
    ],
    "group state"
  ).toEqual(["empty", "unknown", "unknown", "empty", "running"]);
});

it("keeps owner identities that read back from columns and JSON, and portable ones without an OS", () => {
  const first = createPortableProcess({
    id: () => "id-1",
    now: () => 1_700_000_000_000,
  });
  const second = createPortableProcess({ id: () => "id-2", now: () => 0 });
  expect([first, second], "portable").toEqual([
    { pid: 0, started: "2023-11-14T22:13:20.000Z:id-1" },
    { pid: 0, started: "portable:id-2" },
  ]);
  expect(Object.isFrozen(first), "frozen").toBe(true);
  expect(portableProcess(), "one per runtime").toBe(portableProcess());
  expect(
    [neverGone(), neverGone(first), PORTABLE_OWNER_LIVENESS.isGone(first)],
    "never gone"
  ).toEqual([false, false, false]);
  expect(ownerStateOf(PORTABLE_OWNER_LIVENESS, first), "portable state").toBe(
    "unknown"
  );
  expect(PORTABLE_OWNER_LIVENESS.identity(), "portable identity").toBe(
    portableProcess()
  );
  expect([ownerOf(null, null), ownerOf(7, "x")], "from columns").toEqual([
    null,
    { pid: 7, started: "x" },
  ]);
  expect(
    [
      { pid: 7, started: null },
      { pid: 0, started: "x" },
      portableProcess(),
      JSON.parse(JSON.stringify(thisProcess())),
      { pid: 7 },
      { pid: 0, started: null },
      { pid: 0, started: "" },
      { pid: -1, started: "x" },
      { pid: 1.5, started: "x" },
      { pid: 7, started: 7 },
      null,
      "7",
    ].map(isProcessIdentity),
    "identities"
  ).toEqual([
    true,
    true,
    true,
    true,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    false,
  ]);
});
