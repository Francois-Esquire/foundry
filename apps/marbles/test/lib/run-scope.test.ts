import { Step } from "@foundry/workflows/step";
import { describe, expect, it, vi } from "vitest";
import type { AnyDefinition } from "~/lib/definitions";
import { DEFINITION_IDENTITY } from "~/lib/definitions/handles";
import { type RunsSource, scopedRuns } from "~/lib/managers/runs";
import type { RunEnvironment } from "~/lib/runs/environment";
import { Ledger } from "~/lib/runs/ledger";
import { type Frame, RunScope, RunScopes, raceAbort } from "~/lib/runs/scope";

const idle = () =>
  Promise.resolve(
    Step.create<unknown, unknown>({
      execute: () => Promise.resolve(undefined),
      input: {},
      name: "root",
    })
  );

describe("RunScopes", () => {
  it("holds a scope once its root is built and forgets it on settle", async () => {
    const scopes = new RunScopes();
    let opened: RunScope | undefined;
    await scopes.open("run-1", "/tmp", undefined, (scope) => {
      opened = scope;
      expect(scopes.has("run-1")).toBe(false);
      return idle();
    });
    expect(scopes.get("run-1")).toBe(opened);
    expect([...scopes]).toEqual([opened]);
    await scopes.settle("run-1");
    expect(scopes.size).toBe(0);
  });

  it("holds nothing when the build throws", async () => {
    const scopes = new RunScopes();
    await expect(
      scopes.open("run-1", "/tmp", undefined, () =>
        Promise.reject(new Error("no tree"))
      )
    ).rejects.toThrow("no tree");
    expect(scopes.size).toBe(0);
  });

  it("opens each attempt with what its store recorded, ending the attempt before it", async () => {
    const scopes = new RunScopes((runId) =>
      Promise.resolve(
        runId === "run-1"
          ? {
              ledger: { "marbles:root|ask|0": "yes" },
              literals: { root: { n: 1 } },
              session: { id: "session-1" },
            }
          : undefined
      )
    );
    await scopes.open("run-1", "/tmp", undefined, (scope) => {
      expect(scope.session.id).toBe("session-1");
      expect(scope.ledger.get("marbles:root|ask|0")).toBe("yes");
      expect(scope.literal(["root"], { n: 2 })).toEqual({ n: 1 });
      scope.ledger.set("marbles:root|ask|1", "unfiled");
      return idle();
    });
    const first = scopes.get("run-1");
    await scopes.open("run-1", "/tmp", undefined, (scope) => {
      expect(first?.signal.aborted).toBe(true);
      expect(scope.session.id).toBe("session-1");
      expect(scope.ledger.get("marbles:root|ask|1")).toBeUndefined();
      return idle();
    });
  });

  it("opens an attempt of a run its store holds nothing for with what the attempt before it kept", async () => {
    const scopes = new RunScopes();
    let session = "";
    await scopes.open("run-2", "/tmp", undefined, (scope) => {
      session = scope.session.id;
      scope.ledger.set("marbles:root|ask|0", "kept");
      return idle();
    });
    await scopes.open("run-2", "/tmp", undefined, (scope) => {
      expect(scope.session.id).toBe(session);
      expect(scope.ledger.get("marbles:root|ask|0")).toBe("kept");
      return idle();
    });
  });

  it("offers each frame the prompt its latest pause was resumed with until a turn takes it", async () => {
    const scopes = new RunScopes();
    const pause = (index: number) =>
      JSON.stringify([["root"], `marbles.pause:${String(index)}`, 0]);
    await scopes.open(
      "run-1",
      "/tmp",
      undefined,
      (scope) => {
        const frame = scope.frame(["root"]);
        expect(scope.pauseName(frame)).toBe("marbles.pause:2");
        scope.offerResumePrompt(frame);
        scope.offerResumePrompt(frame);
        expect(scope.takeResumePrompt(frame)).toBe("second");
        expect(scope.takeResumePrompt(frame)).toBeUndefined();
        scope.offerResumePrompt(frame);
        expect(frame.resumePrompt).toBeUndefined();
        return idle();
      },
      new Map([
        [pause(1), { prompt: "second" }],
        [pause(0), { prompt: "first" }],
      ])
    );
  });
});

describe("RunScope", () => {
  it("creates one frame per path and chains its signal under the run's", () => {
    const scope = new RunScope("run-2", "/tmp");
    const frame = scope.frame(["root", "a"]);
    expect(scope.frame(["root", "a"])).toBe(frame);
    expect(frame.key).toBe("root.a");
    expect(frame.signal.aborted).toBe(false);
    scope.abort(new Error("stop"));
    expect(frame.signal.aborted).toBe(true);
    expect(scope.frame(["root", "b"]).signal.aborted).toBe(true);
  });

  it("counts occurrences per kind and restarts them in each attempt, refusing claims from the one before", async () => {
    const scope = new RunScope("run-3", "/tmp");
    const frame = scope.frame(["root"]);
    expect(scope.claim(frame, "ask")).toEqual({
      key: "marbles:root|ask|0",
      occurrence: 0,
    });
    expect(scope.claim(frame, "ask").occurrence).toBe(1);
    expect(scope.claim(frame, "session").occurrence).toBe(0);
    const next = await scope.enter(frame);
    expect(scope.frame(["root"])).toBe(next);
    expect(scope.claim(next, "ask").occurrence).toBe(0);
    expect(() => scope.claim(frame, "ask")).toThrow("began another attempt");
    expect(scope.claim(next, "ask").occurrence).toBe(1);
  });

  it("waits for detached children before a body re-enters", async () => {
    const scope = new RunScope("run-4", "/tmp");
    const frame = scope.frame(["root"]);
    let settled = false;
    frame.detached = [
      new Promise((resolve) =>
        setTimeout(() => {
          settled = true;
          resolve(undefined);
        }, 10)
      ),
    ];
    await scope.enter(frame);
    expect(settled).toBe(true);
    expect(frame.detached).toEqual([]);
  });

  it("closes what frames opened when it settles, including what they open meanwhile", async () => {
    const scope = new RunScope("run-5", "/tmp");
    const closed: string[] = [];
    const root = scope.frame(["root"]);
    root.opened.add({
      close: () => {
        closed.push("a");
        root.opened.add({
          close: () => {
            closed.push("opened while closing");
          },
        });
      },
    });
    scope.frame(["root", "x"]).opened.add({
      close: () => {
        closed.push("b");
        throw new Error("ignored");
      },
    });
    await scope.settle();
    expect(closed.sort()).toEqual(["a", "b", "opened while closing"]);
  });

  it("closes a handle and disposes an environment that arrive once it has settled", async () => {
    const scope = new RunScope("run-late", "/tmp");
    const frame = scope.frame(["root"]);
    await scope.settle("failed");
    const closed: string[] = [];
    scope.hold(frame, {
      close: () => {
        closed.push("session");
      },
    });
    const disposed: string[] = [];
    const environment = {
      dispose: (outcome: string) => {
        disposed.push(outcome);
        return Promise.resolve();
      },
    } as unknown as RunEnvironment;
    await expect(scope.registerEnvironment(environment)).rejects.toThrow(
      "attempt ended (failed)"
    );
    expect(disposed).toEqual(["failed"]);
    await vi.waitFor(() => expect(closed).toEqual(["session"]));
    expect(frame.opened.size).toBe(0);
  });

  it("closes child harnesses before parent VMs and waits for terminal writes", async () => {
    const scope = new RunScope("run-close-order", "/tmp");
    const closed: string[] = [];
    scope.frame(["root"]).opened.add({
      close() {
        closed.push("vm");
      },
    });
    scope.frame(["root", "child"]).opened.add({
      async close() {
        await Promise.resolve();
        closed.push("transcript");
      },
    });
    await scope.settle();
    expect(closed).toEqual(["transcript", "vm"]);
  });

  it("raceAbort rejects a running body when its frame aborts", async () => {
    const scope = new RunScope("run-6", "/tmp");
    const frame = scope.frame(["root"]);
    const never = new Promise<string>(() => undefined);
    const racing = raceAbort(frame, never);
    frame.controller.abort(new Error("cancelled"));
    await expect(racing).rejects.toThrow("cancelled");
    await expect(raceAbort(frame, Promise.resolve("x"))).rejects.toThrow(
      "cancelled"
    );
  });
});

describe("Ledger", () => {
  it("stores by path, kind, and occurrence", () => {
    const ledger = new Ledger();
    const key = Ledger.key(["root", "a"], "session", 1);
    expect(key).toBe("marbles:root.a|session|1");
    expect(ledger.has(key)).toBe(false);
    ledger.set(key, { id: "s1" });
    expect(ledger.get<{ id: string }>(key)?.id).toBe("s1");
    expect(ledger.size).toBe(1);
  });

  it("pause spends the step controller and re-entry reissues it", async () => {
    const scope = new RunScope("run-pause", "/tmp");
    const frame = scope.frame(["root", "step"]);
    expect(scope.pause("root.step", "hold on")).toBe(true);
    expect(frame.signal.aborted).toBe(true);
    expect(frame.paused).toEqual({ reason: "hold on" });
    expect(scope.pause("root.step")).toBe(false);
    expect(scope.pause("root.other")).toBe(false);
    const resumed = await scope.enter(frame);
    expect(resumed.paused).toBeUndefined();
    expect(resumed.signal.aborted).toBe(false);
    scope.abort(new Error("all stop"));
    expect(resumed.signal.aborted).toBe(true);
    expect((await scope.enter(resumed)).signal.aborted).toBe(true);
  });

  it("pause suspends the subtree and a step entering under it suspends at once", async () => {
    const scope = new RunScope("run-subtree", "/tmp");
    const root = scope.frame(["flow"]);
    const child = scope.frame(["flow", "a"]);
    const other = scope.frame(["other"]);
    expect(scope.pause("flow", "hold")).toBe(true);
    expect(root.signal.aborted).toBe(true);
    expect(child.signal.aborted).toBe(true);
    expect(child.paused).toEqual({ reason: "hold" });
    expect(other.signal.aborted).toBe(false);
    const late = scope.frame(["flow", "b"]);
    expect(late.signal.aborted).toBe(false);
    const entered = await scope.enter(late);
    expect(entered.paused).toEqual({ reason: "hold" });
    expect(entered.signal.aborted).toBe(true);
    const resumed = await scope.enter(root);
    expect(resumed.paused).toBeUndefined();
    expect(resumed.signal.aborted).toBe(false);
    const again = await scope.enter(child);
    expect(again.paused).toBeUndefined();
    expect(again.signal.aborted).toBe(false);
  });
});

describe("scoped runs", () => {
  function raw(value: string, identity?: string): AnyDefinition {
    const definition: AnyDefinition = { fn: () => value, kind: "step" };
    if (identity !== undefined) {
      Object.defineProperty(definition, DEFINITION_IDENTITY, {
        value: identity,
      });
    }
    return definition;
  }

  function recording(landed: Promise<void> = Promise.resolve()) {
    const launched: AnyDefinition[] = [];
    const source = {
      enqueue: async (definition: AnyDefinition) => {
        launched.push(definition);
        const id = `rn-${String(launched.length)}`;
        await landed;
        return { id, result: Promise.resolve(undefined) };
      },
      resultOf: () => Promise.resolve(undefined),
    } as unknown as RunsSource;
    const scope = new RunScope("rn-parent", process.cwd());
    const runsIn = (frame: Frame) =>
      scopedRuns(source, { frame, scope, write: () => undefined });
    return { frame: scope.frame(["parent"]), launched, runsIn, scope };
  }

  describe("a launch from a run body", () => {
    it("reuses the run recorded at its place for a definition the authoring words did not build", async () => {
      const { frame, launched, runsIn, scope } = recording();
      const first = await runsIn(frame).enqueue(raw("first"), {});
      const retried = runsIn(await scope.enter(frame));
      const again = await retried.enqueue(raw("second"), {});
      expect(again.id).toBe(first.id);
      expect(launched).toHaveLength(1);
    });

    it("launches anew when the definition built at its place differs, and reuses the same one", async () => {
      const { frame, launched, runsIn, scope } = recording();
      const first = await runsIn(frame).enqueue(
        raw("first", "catalog:a#1"),
        {}
      );
      const second = await scope.enter(frame);
      const switched = await runsIn(second).enqueue(
        raw("second", "catalog:a#2"),
        {}
      );
      const third = await scope.enter(second);
      const same = await runsIn(third).enqueue(
        raw("second", "catalog:a#2"),
        {}
      );
      expect(switched.id).not.toBe(first.id);
      expect(same.id).toBe(switched.id);
      expect(launched).toHaveLength(2);
    });

    it("keeps a launch that lands after its attempt was replaced out of the next attempt", async () => {
      let land: () => void = () => undefined;
      const { frame, launched, runsIn, scope } = recording(
        new Promise<void>((resolve) => {
          land = resolve;
        })
      );
      const late = runsIn(frame).enqueue(raw("first"), {});
      const next = await scope.enter(frame);
      land();
      expect((await late).id, "the abandoned body gets its run").toBe("rn-1");
      const own = await runsIn(next).enqueue(raw("first"), {});
      expect(own.id, "the next attempt launches its own").toBe("rn-2");
      const replay = await runsIn(await scope.enter(next)).enqueue(
        raw("first"),
        {}
      );
      expect(replay.id).toBe(own.id);
      expect(launched).toHaveLength(2);
    });
  });
});
