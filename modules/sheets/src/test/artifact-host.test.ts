import { createFakeGateway } from "@foundry/agentic-kit/testing";
import { GatewayRelayError } from "@foundry/agentic-kit/view";
import { expect, it } from "vitest";
import type { WatchEvent } from "../draft";
import { ArtifactWorkbookHost } from "../editor/artifact-host";
import { WORKBOOK_MAX_BYTES, WORKBOOK_MIME } from "../workbook/file";

const CHUNK = 4;

function entry(
  text: string,
  {
    bytes = 0,
    contentIds = [] as string[],
    digest = "d1",
    digests = [] as string[],
  } = {}
) {
  const data = new TextEncoder().encode(text);
  const totalBytes = bytes || data.length;
  const reads = [...digests];
  const contents = [...contentIds];
  const gateway = createFakeGateway({
    binding(input) {
      const fields = input as Record<string, unknown>;
      return {
        artifactId: "art-1",
        binding: String(fields.binding ?? "b"),
        contentId: contents.shift() ?? "content",
        entry: {
          bytes: totalBytes,
          digest,
          mime: WORKBOOK_MIME,
          path: "budget.workbook.json",
        },
        mode: "write",
        name: "Budget",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
    },
    read(input) {
      const fields = input as Record<string, unknown>;
      const offset = Number(fields.offset);
      const end = Math.min(offset + CHUNK, data.length);
      return {
        bytes: totalBytes,
        data: btoa(String.fromCharCode(...data.slice(offset, end))),
        digest: reads.shift() ?? digest,
        mime: WORKBOOK_MIME,
        next: end < data.length ? end : null,
        offset,
      };
    },
  });
  return { gateway, requests: gateway.artifactCalls };
}

const unaborted = () => new AbortController().signal;

it("reads an entry in chunks atomically, decoding UTF-8 across chunk edges", async () => {
  const text = '{"name":"Ünïcode €"}';
  const { gateway, requests } = entry(text);
  const read = await new ArtifactWorkbookHost(gateway.client).read(
    "b",
    unaborted()
  );
  expect(read).toEqual({
    base: { contentId: "content", digest: "d1" },
    name: "Budget",
    text,
    writable: true,
  });
  expect(requests[0]).toEqual({
    alias: "binding",
    input: { binding: "b", refresh: true },
  });
  expect(requests.at(-1)).toEqual({
    alias: "binding",
    input: { binding: "b", refresh: true },
  });
  expect(
    requests.filter(({ alias }) => alias === "read").length
  ).toBeGreaterThan(3);
});

it("retries when digest or contentId drifts during a bound read, and fails with concurrent-change after exhausting attempts", async () => {
  const drifted = entry("abcdefghij", {
    contentIds: ["c1", "c2", "c2", "c2"],
  });
  const read = await new ArtifactWorkbookHost(drifted.gateway.client).read(
    "b",
    unaborted(),
    { refresh: true }
  );
  expect(read.base).toEqual({ contentId: "c2", digest: "d1" });
  expect(read.text).toBe("abcdefghij");

  const changing = entry("abcdefghij", {
    digests: ["d2", "d2", "d2", "d2", "d2", "d2", "d2", "d2", "d2"],
  });
  await expect(
    new ArtifactWorkbookHost(changing.gateway.client).read("b", unaborted())
  ).rejects.toMatchObject({ code: "concurrent-change" });
});

it("refuses an entry larger than a workbook file on the first chunk", async () => {
  const { gateway, requests } = entry("{}", {
    bytes: WORKBOOK_MAX_BYTES + 1,
  });
  await expect(
    new ArtifactWorkbookHost(gateway.client).read("b", unaborted())
  ).rejects.toMatchObject({ code: "too-large" });
  expect(requests.map(({ alias }) => alias)).toEqual(["binding", "read"]);
});

it("stops reading once aborted", async () => {
  const controller = new AbortController();
  const { gateway, requests } = entry("abcdefghij");
  const originalRead = gateway.handlers.read;
  gateway.handlers.read = async (input, signal) => {
    const answer = await originalRead?.(input, signal);
    controller.abort();
    return answer;
  };
  await expect(
    new ArtifactWorkbookHost(gateway.client).read("b", controller.signal)
  ).rejects.toThrow();
  expect(requests.filter(({ alias }) => alias === "read")).toHaveLength(1);
});

it("resumes a dropped watch after the last version it reported", async () => {
  const event: WatchEvent = {
    contentId: "content",
    entry: { digest: "d2" },
    kind: "change",
  };
  const gateway = createFakeGateway();
  const firstStream = gateway.queueWatchStream();
  firstStream.push(event);
  firstStream.complete();
  const secondStream = gateway.queueWatchStream();
  secondStream.push(event);

  const controller = new AbortController();
  const events = new ArtifactWorkbookHost(gateway.client, {
    reconnectDelay: () => Promise.resolve(),
  })
    .watch("b", { contentId: "content", digest: "d1" }, controller.signal)
    [Symbol.asyncIterator]();
  expect((await events.next()).value).toEqual(event);
  const second = await events.next();
  expect(second.value).toEqual(event);
  expect(gateway.watchQueries.map((query) => query.toString())).toEqual([
    "binding=b&contentId=content&digest=d1",
    "binding=b&contentId=content&digest=d2",
  ]);
  controller.abort();
  expect((await events.next()).done).toBe(true);
});

it("explains a save whose answer was too large using structured GatewayRelayError.code", async () => {
  const gateway = createFakeGateway({
    save: () =>
      Promise.reject(
        new GatewayRelayError("capacity-exceeded", "Response exceeded cap")
      ),
  });
  await expect(
    new ArtifactWorkbookHost(gateway.client).save("b", "d1", "{}", unaborted())
  ).rejects.toThrow("The version saved elsewhere may be too large for Sheets");
});

it("retains the same request ID across uncertain retries for save (with retry: true), create, and createCopy", async () => {
  let failSaveOnce = true;
  let failCreateOnce = true;
  let failCopyOnce = true;

  const gateway = createFakeGateway({
    create(input) {
      const payload = input as Record<string, unknown>;
      if (payload.name === "Untitled workbook" && failCreateOnce) {
        failCreateOnce = false;
        throw new TypeError("network reset");
      }
      if (payload.name === "Budget Copy" && failCopyOnce) {
        failCopyOnce = false;
        throw new GatewayRelayError("uncertain", "host reply lost");
      }
      return {
        artifactId: "art-new",
        binding: "bind-new",
        bytes: 2,
        contentId: "c-new",
        digest: "d-new",
        evidence: "recorded",
        mode: "write",
        path: String(payload.path),
        retried: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
    },
    save() {
      if (failSaveOnce) {
        failSaveOnce = false;
        throw new GatewayRelayError("transport-closed", "connection dropped");
      }
      return { digest: "d2", kind: "saved" };
    },
  });

  const host = new ArtifactWorkbookHost(gateway.client);

  await expect(
    host.save("b", "d1", '{"v":1}', unaborted(), "c1")
  ).rejects.toMatchObject({ code: "transport-closed" });
  const saved = await host.save("b", "d1", '{"v":1}', unaborted(), "c1");
  expect(saved).toEqual({ digest: "d2", kind: "saved" });

  const saveCalls = gateway.artifactCalls
    .filter((c) => c.alias === "save")
    .map((c) => c.input as Record<string, unknown>);
  expect(saveCalls).toHaveLength(2);
  expect(saveCalls[0]?.retry).toBeUndefined();
  expect(saveCalls[1]?.retry).toBe(true);
  expect(saveCalls[1]?.request).toBe(saveCalls[0]?.request);

  await expect(host.create('{"blank":true}', unaborted())).rejects.toThrow(
    "network reset"
  );
  expect(await host.create('{"blank":true}', unaborted())).toBe("bind-new");

  const createCalls = gateway.artifactCalls
    .filter((c) => c.alias === "create")
    .map((c) => c.input as Record<string, unknown>)
    .filter((input) => input.name === "Untitled workbook");
  expect(createCalls).toHaveLength(2);
  expect(createCalls[1]?.request).toBe(createCalls[0]?.request);

  await expect(
    host.createCopy("Budget Copy", '{"copy":true}', unaborted())
  ).rejects.toMatchObject({ code: "uncertain" });
  const copied = await host.createCopy(
    "Budget Copy",
    '{"copy":true}',
    unaborted()
  );
  expect(copied).toMatchObject({ artifactId: "art-new", name: "Budget Copy" });

  const copyCalls = gateway.artifactCalls
    .filter((c) => c.alias === "create")
    .map((c) => c.input as Record<string, unknown>)
    .filter((input) => input.name === "Budget Copy");
  expect(copyCalls).toHaveLength(2);
  expect(copyCalls[1]?.request).toBe(copyCalls[0]?.request);
});

it("paginates listReferences across all cursors and verifies digest consistency in readReference", async () => {
  const listCursors: Array<string | undefined> = [];
  const readDigests = ["r1", "r2", "r2", "r2"];
  const text = "abcdefgh";
  const bytes = new TextEncoder().encode(text);

  const gateway = createFakeGateway({
    files(input) {
      const payload = input as Record<string, unknown>;
      const cursor =
        typeof payload.cursor === "string" ? payload.cursor : undefined;
      listCursors.push(cursor);
      if (!cursor) {
        return {
          items: [
            {
              artifactId: "a1",
              contentId: "c1",
              entry: {
                bytes: 10,
                digest: "d1",
                mime: "text/markdown",
                path: "one.md",
              },
              name: "One",
              type: "text/markdown",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          next: "page-2",
        };
      }
      return {
        items: [
          {
            artifactId: "a2",
            contentId: "c2",
            entry: {
              bytes: 20,
              digest: "d2",
              mime: WORKBOOK_MIME,
              path: "two.workbook.json",
            },
            name: "Two",
            type: WORKBOOK_MIME,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        next: null,
      };
    },
    read(input) {
      const payload = input as Record<string, unknown>;
      const offset = Number(payload.offset);
      const end = Math.min(offset + CHUNK, bytes.length);
      return {
        bytes: bytes.length,
        data: btoa(String.fromCharCode(...bytes.slice(offset, end))),
        digest: readDigests.shift() ?? "r2",
        mime: "text/markdown",
        next: end < bytes.length ? end : null,
        offset,
      };
    },
  });

  const host = new ArtifactWorkbookHost(gateway.client);
  const refs = await host.listReferences(unaborted());
  expect(listCursors).toEqual([undefined, "page-2"]);
  expect(refs).toEqual([
    { artifactId: "a1", mime: "text/markdown", name: "One", path: "one.md" },
    {
      artifactId: "a2",
      mime: WORKBOOK_MIME,
      name: "Two",
      path: "two.workbook.json",
    },
  ]);

  const refContent = await host.readReference("a1", unaborted());
  expect(refContent).toEqual({
    artifactId: "a1",
    mime: "text/markdown",
    name: "a1",
    text,
  });
  expect(readDigests).toHaveLength(0);
});
