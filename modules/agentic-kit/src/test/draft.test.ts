import {
  answered,
  createArtifactEntryClient,
  dirty,
  edit,
  isUncertainOutcome,
  keepMine,
  observed,
  opened,
  reloaded,
  safeRelativePath,
  takeTheirs,
} from "@foundry/agentic-kit/draft";
import { GatewayRelayError } from "@foundry/agentic-kit/view";
import { describe, expect, it } from "vitest";
import { createFakeGateway } from "./helpers/gateway";

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

describe("Draft state, ArtifactEntryClient, request retention, and outcome classification", () => {
  it("tracks Draft contentId fences across edits, conflicts, observations, and reloads", () => {
    let draft = opened({ contentId: "c1", digest: "d1" }, "hello");
    expect(dirty(draft), "clean on open").toBe(false);
    draft = edit(draft, "hello world");
    expect(dirty(draft), "dirty after edit").toBe(true);

    draft = answered(draft, "hello world", {
      current: { contentId: "c2", digest: "d2", text: "remote text" },
      kind: "conflict",
    });
    expect(draft.conflict, "conflict stores contentId").toEqual({
      contentId: "c2",
      digest: "d2",
      text: "remote text",
    });

    const kept = keepMine(draft);
    expect(kept.base, "keepMine updates contentId & digest").toEqual({
      contentId: "c2",
      digest: "d2",
    });
    expect(kept.text, "keepMine preserves local edits").toBe("hello world");

    const taken = takeTheirs(draft);
    expect(taken.base, "takeTheirs updates contentId & digest").toEqual({
      contentId: "c2",
      digest: "d2",
    });
    expect(taken.text, "takeTheirs adopts remote text").toBe("remote text");

    const obs = observed(taken, {
      contentId: "c3",
      entry: { digest: "d3" },
      kind: "change",
    });
    expect(obs.reload, "clean draft requests reload").toEqual({
      contentId: "c3",
      digest: "d3",
    });
    const rel = reloaded(obs.draft, { contentId: "c3", digest: "d3" }, "v3");
    expect(rel.text).toBe("v3");
    expect(safeRelativePath("My / Weird..File.md", "text/markdown")).toBe(
      "my-weird-file.md"
    );
  });

  it("handles chunked read restart, openBoundEntry without silent refresh, reloadBoundEntry fast fail, list, and watch", async () => {
    const fake = createFakeGateway();
    let readCallCount = 0;
    const v1 = new TextEncoder().encode("ABCD");
    const v2 = new TextEncoder().encode("WXYZ");

    fake.handlers.read = (raw) => {
      const { offset } = raw as { offset: number };
      readCallCount += 1;
      if (readCallCount === 1) {
        return {
          bytes: 4,
          data: toBase64(v1.slice(0, 2)),
          digest: "d1",
          mime: "text/markdown",
          next: 2,
          offset: 0,
        };
      }
      if (readCallCount === 2) {
        return {
          bytes: 4,
          data: toBase64(v2.slice(2, 4)),
          digest: "d2",
          mime: "text/markdown",
          next: null,
          offset: 2,
        };
      }
      const slice = offset === 0 ? v2.slice(0, 2) : v2.slice(2, 4);
      return {
        bytes: 4,
        data: toBase64(slice),
        digest: "d2",
        mime: "text/markdown",
        next: offset === 0 ? 2 : null,
        offset,
      };
    };

    fake.handlers.files = () => ({
      items: [
        {
          artifactId: "a1",
          contentId: "c1",
          entry: {
            bytes: 10,
            digest: "d1",
            mime: "text/markdown",
            path: "a.md",
          },
          name: "Doc A",
          type: "text/markdown",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      next: "cursor-2",
    });

    const artifacts = createArtifactEntryClient(fake.client);
    const readResult = await artifacts.readAll({ binding: "b1" });
    expect(readResult.text, "restarted read succeeds with v2").toBe("WXYZ");
    expect(readResult.digest).toBe("d2");

    const page = await artifacts.list();
    expect(page.items.length).toBe(1);
    expect(page.next).toBe("cursor-2");

    let bindingResolveCount = 0;
    fake.handlers.binding = () => {
      bindingResolveCount += 1;
      const version = bindingResolveCount === 1 ? 1 : 2;
      return {
        artifactId: "art-b",
        binding: "bind-atomic",
        contentId: `cnt-${String(version)}`,
        entry: {
          bytes: 2,
          digest: `d-${String(version)}`,
          mime: "text/plain",
          path: "doc.txt",
        },
        mode: "write",
        name: "Doc",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
    };
    fake.handlers.read = () => ({
      bytes: 2,
      data: btoa("v2"),
      digest: "d-2",
      mime: "text/plain",
      next: null,
      offset: 0,
    });

    const openedBound = await artifacts.openBoundEntry("bind-atomic");
    expect(openedBound.base, "retried until binding + read matched").toEqual({
      contentId: "cnt-2",
      digest: "d-2",
    });
    expect(openedBound.text).toBe("v2");
    const openBindingCalls = fake.artifactCalls.filter(
      (call) => call.alias === "binding"
    );
    expect(
      openBindingCalls.every(
        (call) => !("refresh" in (call.input as Record<string, unknown>))
      ),
      "openBoundEntry never forces refresh: true"
    ).toBe(true);

    const reloadedBound = await artifacts.reloadBoundEntry(
      "bind-atomic",
      "cnt-2"
    );
    expect(reloadedBound.base.contentId).toBe("cnt-2");

    const callsBeforeMismatch = fake.artifactCalls.length;
    await expect(
      artifacts.reloadBoundEntry("bind-atomic", "cnt-stale"),
      "mismatched expectedContentId fails immediately with conflict"
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      fake.artifactCalls.length - callsBeforeMismatch,
      "mismatched expectedContentId stops after a single binding resolve without retries or reads"
    ).toBe(1);

    const s1 = fake.queueWatchStream();
    const s2 = fake.queueWatchStream();
    const seenEvents: unknown[] = [];
    const watchCtrl = new AbortController();
    let delayCalls = 0;

    const watchDone = artifacts.watch(
      { binding: "b1" },
      { contentId: "c1", digest: "d1" },
      (ev) => seenEvents.push(ev),
      {
        async reconnectDelay() {
          delayCalls += 1;
        },
        signal: watchCtrl.signal,
      }
    );

    s1.push({ contentId: "c2", entry: { digest: "d2" }, kind: "change" });
    s1.error("transport-closed", "dropped");
    s2.error("unauthorized", "revoked");
    await watchDone;

    expect(delayCalls, "reconnected once using injectable delay").toBe(1);
    expect(seenEvents).toEqual([
      { contentId: "c2", entry: { digest: "d2" }, kind: "change" },
      {
        code: "transport-closed",
        kind: "unavailable",
        message: "Live updates are disconnected. Reconnecting…",
        terminal: false,
      },
      {
        code: "unauthorized",
        kind: "unavailable",
        message: "Live updates are unavailable: access was denied.",
        terminal: true,
      },
    ]);
  });

  it("classifies uncertain vs definitive outcomes and retains request IDs across uncertain save and create retries", async () => {
    expect(isUncertainOutcome(new TypeError("Failed to fetch"))).toBe(true);
    for (const code of [
      "transport-closed",
      "uncertain",
      "timeout",
      "service-unavailable",
      "http-408",
      "http-502",
      "http-503",
      "http-504",
    ]) {
      expect(
        isUncertainOutcome(new GatewayRelayError(code)),
        `uncertain code: ${code}`
      ).toBe(true);
    }
    for (const code of [
      "conflict",
      "concurrent-change",
      "denied",
      "invalid-input",
      "not-found",
      "read-only",
      "too-large",
      "capacity-exceeded",
      "cancelled",
      "unauthorized",
      "provider-failure",
      "http-409",
    ]) {
      expect(
        isUncertainOutcome(new GatewayRelayError(code)),
        `definitive code: ${code}`
      ).toBe(false);
    }

    const fake = createFakeGateway();
    const artifacts = createArtifactEntryClient(fake.client);

    let saveAttempt = 0;
    fake.handlers.save = () => {
      saveAttempt += 1;
      if (saveAttempt === 1) {
        throw new GatewayRelayError("transport-closed", "Lost connection");
      }
      if (saveAttempt === 2) {
        return { kind: "uncertain", reason: "Receipt pending" };
      }
      if (saveAttempt === 3) {
        return {
          contentId: "c2",
          digest: "d3",
          evidence: "recovery-required",
          kind: "saved",
          retried: true,
        };
      }
      throw new GatewayRelayError("conflict", "Remote changed");
    };

    const saveInput = {
      expectedContentId: "c1",
      expectedDigest: "d2",
      retentionKey: "save:b1",
      target: { binding: "b1" } as const,
      text: "WXYZ!",
    };

    await expect(artifacts.save(saveInput)).rejects.toMatchObject({
      code: "transport-closed",
    });
    const retainedSaveId = artifacts.getRetainedRequest("save:b1");
    expect(retainedSaveId, "uncertain throw retains request ID").toBeTruthy();

    const uncertainAnswer = await artifacts.save(saveInput);
    expect(uncertainAnswer.kind).toBe("uncertain");
    expect(
      artifacts.getRetainedRequest("save:b1"),
      "uncertain answer keeps request ID"
    ).toBe(retainedSaveId);

    const saved = await artifacts.save(saveInput);
    expect(saved).toMatchObject({
      contentId: "c2",
      digest: "d3",
      evidence: "recovery-required",
      kind: "saved",
    });
    expect(
      artifacts.getRetainedRequest("save:b1"),
      "settlement clears retained request ID"
    ).toBeUndefined();

    await expect(artifacts.save(saveInput)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(
      artifacts.getRetainedRequest("save:b1"),
      "definitive rejection clears retained request ID"
    ).toBeUndefined();

    const saveCalls = fake.artifactCalls
      .filter((call) => call.alias === "save")
      .map(
        (call) =>
          call.input as {
            readonly request: string;
            readonly retry?: boolean;
          }
      );
    expect(saveCalls[0]?.request).toBe(retainedSaveId);
    expect(saveCalls[0]?.retry).toBeUndefined();
    expect(saveCalls[1]?.request).toBe(retainedSaveId);
    expect(saveCalls[1]?.retry).toBe(true);
    expect(saveCalls[2]?.request).toBe(retainedSaveId);
    expect(saveCalls[2]?.retry).toBe(true);
    expect(saveCalls[3]?.request).not.toBe(retainedSaveId);
    expect(saveCalls[3]?.retry).toBeUndefined();

    const originalCreate = fake.handlers.create;
    let createAttempt = 0;
    fake.handlers.create = (input) => {
      createAttempt += 1;
      if (createAttempt === 1) {
        throw new GatewayRelayError("timeout", "Timed out");
      }
      return originalCreate?.(input) as never;
    };

    await expect(
      artifacts.create({
        content: "copy",
        mime: "text/plain",
        name: "Copy",
        retentionKey: "copy:b1",
      })
    ).rejects.toMatchObject({ code: "timeout" });
    const retainedCreateId = artifacts.getRetainedRequest("copy:b1");
    expect(retainedCreateId).toBeTruthy();

    const created = await artifacts.create({
      content: "copy",
      mime: "text/plain",
      name: "Copy",
      retentionKey: "copy:b1",
    });
    expect(created.artifactId).toBe("art-1");
    expect(artifacts.getRetainedRequest("copy:b1")).toBeUndefined();

    const createCalls = fake.artifactCalls
      .filter((call) => call.alias === "create")
      .map((call) => call.input as { readonly request: string });
    expect(createCalls[0]?.request).toBe(retainedCreateId);
    expect(createCalls[1]?.request).toBe(retainedCreateId);

    fake.handlers.create = () => {
      throw new GatewayRelayError("transport-closed", "Offline");
    };
    await expect(
      artifacts.create({
        content: "x",
        mime: "text/plain",
        name: "X",
        retentionKey: "clear-me",
      })
    ).rejects.toMatchObject({ code: "transport-closed" });
    expect(artifacts.getRetainedRequest("clear-me")).toBeTruthy();
    artifacts.clearRetainedRequest("clear-me");
    expect(artifacts.getRetainedRequest("clear-me")).toBeUndefined();
  });
  it("rejects stalled and incorrectly offset chunks and propagates consumer watch errors", async () => {
    const fake = createFakeGateway();
    const artifacts = createArtifactEntryClient(fake.client);
    for (const chunk of [
      { data: "", next: 0, offset: 0 },
      { data: btoa("x"), next: null, offset: 1 },
    ]) {
      let calls = 0;
      fake.handlers.read = () => {
        calls += 1;
        if (calls > 2) {
          throw new Error("Read did not terminate");
        }
        return { bytes: 1, digest: "d1", mime: "text/plain", ...chunk };
      };
      await expect(artifacts.readAll({ binding: "b1" })).rejects.toMatchObject({
        code: "provider-failure",
      });
      expect(calls).toBe(1);
    }
    const stream = fake.queueWatchStream();
    const failure = new Error("Editor update failed");
    const seen: unknown[] = [];
    const done = artifacts.watch(
      { binding: "b1" },
      null,
      (event) => {
        seen.push(event);
        if (event.kind === "change") {
          throw failure;
        }
      },
      {
        reconnectDelay: () => {
          throw new Error("Consumer error triggered reconnect");
        },
        signal: new AbortController().signal,
      }
    );
    const update = {
      contentId: "c2",
      entry: { digest: "d2" },
      kind: "change",
    } as const;
    stream.push(update);
    await expect(done).rejects.toBe(failure);
    expect(seen).toEqual([update]);
  });
});
