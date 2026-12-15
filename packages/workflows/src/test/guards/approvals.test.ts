import type { JsonValue } from "@foundry/lib/json";
import { suspendForApproval } from "@foundry/workflows/approval";
import {
  parseSuspensionOccurrenceKey,
  suspensionOccurrenceKey,
} from "@foundry/workflows/executable";
import { workflowHandler } from "@foundry/workflows/queue-handler";
import { Step } from "@foundry/workflows/step";
import { Workflow } from "@foundry/workflows/workflow";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { hosted, jobIn, queueStores, until } from "../helpers/queue";

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

const memory = async () => {
  const [entry] = queueStores;
  if (entry === undefined) {
    throw new Error("no memory store");
  }
  return await entry[1]();
};

describe("approval and suspension key safety", () => {
  it("resets suspension occurrence counters on in-drive step retry", async () => {
    let attempts = 0;
    const retrying = Workflow.create<null, string>({
      config: { retry: { maxAttempts: 2 } },
      execute: async (_input, ctx) => {
        attempts += 1;
        const token = await ctx.suspend<string>({
          name: "token",
          reason: "need token",
        });
        if (attempts === 1) {
          throw new Error("transient failure after suspend");
        }
        return `ok:${token}`;
      },
      input: null,
      name: "retry-suspend",
    });

    await expect(
      retrying.run(),
      "initial run suspends at occurrence 0"
    ).rejects.toMatchObject({ name: "SuspendSignal" });
    attempts = 0;
    await retrying.resumeOccurrence(["retry-suspend"], "token", 0, "secret-1");
    expect(
      await retrying.run(),
      "retry re-consumes occurrence 0 instead of shifting to occurrence 1"
    ).toBe("ok:secret-1");
    expect(attempts, "retried once and succeeded").toBe(2);
  });

  it("binds approval suspension keys to kind and canonical request digest so mutated payloads never reuse grants", async () => {
    let target = "staging";
    const result = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "mutated-approval",
          workflowHandler(() =>
            Step.create<null, JsonValue>({
              execute: async (_input, ctx) => {
                const currentTarget = target;
                const approved = await suspendForApproval(ctx, {
                  correlationId: "req-1",
                  name: "deploy",
                  parseResolution: (raw) =>
                    (raw as { approved: boolean }).approved,
                  reason: `deploy to ${currentTarget}`,
                  request:
                    currentTarget === "staging"
                      ? { action: "deploy", target: "staging" }
                      : { action: "deploy", target: "prod" },
                });
                return { approved, target: currentTarget };
              },
              input: null,
              name: "mutated-approval",
            })
          )
        );
        const job = yield* queue.submit({
          handler: { name: "mutated-approval" },
        });
        const [first] = yield* until(
          queue.listSuspensions({ state: "pending" }),
          (list) => list.length === 1,
          "first approval"
        );
        if (first === undefined) {
          throw new Error("expected first approval");
        }
        const parsedFirst = parseSuspensionOccurrenceKey(first.key);
        target = "prod";
        yield* queue.resolveSuspension(first.id, { approved: true });
        const [second] = yield* until(
          Effect.map(queue.listSuspensions({ state: "pending" }), (list) =>
            list.filter((item) => item.id !== first.id)
          ),
          (list) => list.length === 1,
          "mutated payload must suspend again"
        );
        if (second === undefined) {
          throw new Error("expected second approval for mutated payload");
        }
        yield* queue.resolveSuspension(second.id, { approved: false });
        const done = yield* jobIn(queue, job.id, "complete");
        return { done, first, parsedFirst, second };
      })
    );

    expect(result.first.key, "mutated payload produces distinct key").not.toBe(
      result.second.key
    );
    expect(result.parsedFirst, "approval key parses kind and digest").toEqual({
      correlationId: "req-1",
      kind: "approval",
      name: "deploy",
      occurrence: 0,
      requestDigest: expect.stringMatching(SHA256_HEX_PATTERN),
      stepPath: ["mutated-approval"],
    });
    expect(result.done.state, "second decision applied").toMatchObject({
      kind: "complete",
      output: { approved: false, target: "prod" },
    });

    const firstReq = Object.fromEntries([
      ["b", 2],
      ["a", 1],
    ]) as JsonValue;
    const secondReq: JsonValue = { a: 1, b: 2 };
    expect(
      JSON.stringify(firstReq),
      "fixture genuinely differs in key order"
    ).not.toBe(JSON.stringify(secondReq));

    let flipOrder = false;
    const canonical = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "canonical-approval",
          workflowHandler(() =>
            Step.create<null, JsonValue>({
              execute: async (_input, ctx) =>
                await suspendForApproval(ctx, {
                  name: "canonical",
                  parseResolution: (raw) =>
                    (raw as { approved: boolean }).approved,
                  reason: "check key order",
                  request: flipOrder ? secondReq : firstReq,
                }),
              input: null,
              name: "canonical-approval",
            })
          )
        );
        const job = yield* queue.submit({
          handler: { name: "canonical-approval" },
        });
        const [pending] = yield* until(
          queue.listSuspensions({ state: "pending" }),
          (list) => list.length === 1,
          "canonical approval"
        );
        if (pending === undefined) {
          throw new Error("expected pending canonical approval");
        }
        flipOrder = true;
        yield* queue.resolveSuspension(pending.id, { approved: true });
        return yield* jobIn(queue, job.id, "complete");
      })
    );
    expect(
      canonical.state,
      "reordered equivalent JSON keys match same approval"
    ).toMatchObject({
      kind: "complete",
      output: true,
    });
  });

  it("never leaks bare-name resolutions across steps, occurrences, or correlationIds, and validates key options", async () => {
    const crossStep = Workflow.attach(
      Step.create<null, JsonValue>({
        execute: async (_input, ctx) => {
          const [a, b] = ctx.children;
          return {
            a: (await a?.run()) as string,
            b: (await b?.run()) as string,
          };
        },
        input: null,
        name: "cross-step",
      })
        .step<null, string>({
          execute: (_input, ctx) =>
            ctx.suspend<string>({ name: "confirm", reason: "step a" }),
          input: null,
          name: "stepA",
        })
        .step<null, string>({
          execute: (_input, ctx) =>
            ctx.suspend<string>({ name: "confirm", reason: "step b" }),
          input: null,
          name: "stepB",
        }),
      null
    );
    await crossStep.run().catch(() => undefined);
    await crossStep.resume("confirm", "from-root");
    await expect(
      crossStep.run(),
      "root bare-name resolution does not leak to child stepA"
    ).rejects.toMatchObject({ name: "SuspendSignal" });
    expect(crossStep.state.suspension?.stepPath, "still at stepA").toEqual([
      "cross-step",
      "stepA",
    ]);

    const crossOccurrence = Workflow.create<null, string>({
      execute: async (_input, ctx) => {
        const first = await ctx.suspend<string>({
          name: "confirm",
          reason: "first",
        });
        const second = await ctx.suspend<string>({
          name: "confirm",
          reason: "second",
        });
        return `${first}:${second}`;
      },
      input: null,
      name: "cross-occ",
    });
    await crossOccurrence.run().catch(() => undefined);
    await crossOccurrence.resume("confirm", "only-first");
    await expect(
      crossOccurrence.run(),
      "bare-name resolution resolves occurrence 0 only, not occurrence 1"
    ).rejects.toMatchObject({ name: "SuspendSignal" });
    expect(
      crossOccurrence.state.suspension?.occurrence,
      "suspended at occurrence 1"
    ).toBe(1);
    await crossOccurrence.resumeOccurrence(
      ["cross-occ"],
      "confirm",
      1,
      "then-second"
    );
    expect(await crossOccurrence.run(), "both occurrences complete").toBe(
      "only-first:then-second"
    );

    const correlated = Workflow.create<null, string>({
      execute: (_input, ctx) =>
        ctx.suspend<string>({
          correlationId: "corr-1",
          name: "confirm",
          reason: "correlated",
        }),
      input: null,
      name: "correlated",
    });
    await correlated.run().catch(() => undefined);
    await correlated.resume("confirm", "bare-value");
    await expect(
      correlated.run(),
      "bare-name resolution does not satisfy a correlated suspension"
    ).rejects.toMatchObject({ name: "SuspendSignal" });
    await correlated.resumeOccurrence(
      ["correlated"],
      "confirm",
      0,
      "scoped-value",
      "corr-1"
    );
    expect(await correlated.run(), "exact correlationId resolves").toBe(
      "scoped-value"
    );

    expect(
      () =>
        suspensionOccurrenceKey(["a"], "n", 0, undefined, {
          kind: "approval",
          requestDigest: "",
        }),
      "empty requestDigest rejected instead of producing unparseable key"
    ).toThrow(RangeError);
    expect(
      () =>
        suspensionOccurrenceKey(["a"], "n", 0, undefined, {
          kind: "",
          requestDigest: "abc",
        }),
      "empty kind rejected instead of producing unparseable key"
    ).toThrow(RangeError);
    await expect(
      correlated.resolveOccurrence(["correlated"], "confirm", 0, true, {
        kind: "approval",
        request: Number.NaN as unknown as JsonValue,
      }),
      "invalid request in resolveOccurrence rejects with typed Error"
    ).rejects.toBeInstanceOf(Error);
    await expect(
      correlated.resolveOccurrence(["correlated"], "confirm", 0, true, {
        kind: "approval",
      }),
      "approval resolution without request rejects with RangeError"
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      correlated.resolveOccurrence(["correlated"], "confirm", 0, true, {
        bindRequest: true,
        kind: "marbles.feed.input",
      }),
      "bindRequest resolution without request rejects with RangeError"
    ).rejects.toBeInstanceOf(RangeError);
  });

  it("snapshots and freezes mutable approval requests before hashing so concurrent mutations cannot desync digest and payload", async () => {
    const mutableRequest = {
      action: "deploy",
      nested: { target: "staging" },
    };
    const wf = Workflow.create<null, boolean>({
      execute: (_input, ctx) => {
        const pending = ctx.suspend<boolean>({
          kind: "approval",
          name: "deploy",
          reason: "ship?",
          request: mutableRequest,
        });
        mutableRequest.nested.target = "production";
        return pending;
      },
      input: null,
      name: "frozen-request",
    });

    await expect(
      wf.run(),
      "suspends with frozen snapshot"
    ).rejects.toMatchObject({ name: "SuspendSignal" });
    expect(
      wf.state.suspension?.request,
      "published request preserves pre-mutation snapshot"
    ).toEqual({ action: "deploy", nested: { target: "staging" } });
    expect(
      Object.isFrozen(wf.state.suspension?.request),
      "published request is frozen"
    ).toBe(true);

    await wf.resumeOccurrence(["frozen-request"], "deploy", 0, true, {
      kind: "approval",
      request: { action: "deploy", nested: { target: "production" } },
    });
    expect(
      wf.status,
      "mutated-payload resolution does not match or requeue"
    ).toBe("suspended");

    await wf.resumeOccurrence(["frozen-request"], "deploy", 0, true, {
      kind: "approval",
      request: { action: "deploy", nested: { target: "staging" } },
    });
    expect(wf.status, "pre-mutation snapshot matches and requeues").toBe(
      "queued"
    );
    expect(await wf.run(), "resolves with pre-mutation digest").toBe(true);
  });

  it("binds request digest on custom suspension kinds when bindRequest is true", async () => {
    let target = "staging";
    const result = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "custom-bound",
          workflowHandler(() =>
            Step.create<null, JsonValue>({
              execute: async (_input, ctx) => {
                const currentTarget = target;
                const answer = await ctx.suspend<{ choice: string }>({
                  bindRequest: true,
                  kind: "marbles.feed.input",
                  name: "marbles.ask#0",
                  reason: `Approve ${currentTarget}?`,
                  request: { mode: "approval", target: currentTarget },
                });
                return { choice: answer.choice, target: currentTarget };
              },
              input: null,
              name: "custom-bound",
            })
          )
        );
        const job = yield* queue.submit({ handler: { name: "custom-bound" } });
        const [first] = yield* until(
          queue.listSuspensions({ state: "pending" }),
          (list) => list.length === 1,
          "first custom bound suspension"
        );
        if (first === undefined) {
          throw new Error("expected first suspension");
        }
        const parsedFirst = parseSuspensionOccurrenceKey(first.key);
        target = "production";
        yield* queue.resolveSuspension(first.id, { choice: "approve" });
        const [second] = yield* until(
          Effect.map(queue.listSuspensions({ state: "pending" }), (list) =>
            list.filter((item) => item.id !== first.id)
          ),
          (list) => list.length === 1,
          "mutated custom bound suspension must re-suspend"
        );
        if (second === undefined) {
          throw new Error("expected second suspension");
        }
        yield* queue.resolveSuspension(second.id, { choice: "reject" });
        const done = yield* jobIn(queue, job.id, "complete");
        return { done, first, parsedFirst, second };
      })
    );

    expect(
      result.first.key,
      "mutated custom request produces new key"
    ).not.toBe(result.second.key);
    expect(result.parsedFirst, "custom kind key parses cleanly").toEqual({
      kind: "marbles.feed.input",
      name: "marbles.ask#0",
      occurrence: 0,
      requestDigest: expect.stringMatching(SHA256_HEX_PATTERN),
      stepPath: ["custom-bound"],
    });
    expect(result.done.state, "second custom decision applied").toMatchObject({
      kind: "complete",
      output: { choice: "reject", target: "production" },
    });
  });
});
