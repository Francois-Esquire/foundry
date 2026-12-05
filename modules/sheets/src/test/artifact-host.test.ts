import { GatewayRelayError } from "@foundry/agentic-kit/view";
import { expect, it, vi } from "vitest";
import type { WatchEvent } from "../draft";
import {
  type ArtifactTransport,
  ArtifactWorkbookHost,
} from "../editor/artifact-host";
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
  const requests: { alias: string; input: Record<string, unknown> }[] = [];
  const reads = [...digests];
  const contents = [...contentIds];
  const transport: ArtifactTransport = {
    async request(alias, input, signal) {
      signal.throwIfAborted();
      const fields = input as Record<string, unknown>;
      requests.push({ alias, input: fields });
      if (alias === "binding") {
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
      }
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
    watch: () => Promise.reject(new Error("not watched")),
  };
  return { requests, transport };
}

const unaborted = () => new AbortController().signal;

it("reads an entry in chunks atomically, decoding UTF-8 across chunk edges", async () => {
  const text = '{"name":"Ünïcode €"}';
  const { requests, transport } = entry(text);
  const read = await new ArtifactWorkbookHost(transport).read("b", unaborted());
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
  const read = await new ArtifactWorkbookHost(drifted.transport).read(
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
    new ArtifactWorkbookHost(changing.transport).read("b", unaborted())
  ).rejects.toMatchObject({ code: "concurrent-change" });
});

it("refuses an entry larger than a workbook file on the first chunk", async () => {
  const { requests, transport } = entry("{}", {
    bytes: WORKBOOK_MAX_BYTES + 1,
  });
  await expect(
    new ArtifactWorkbookHost(transport).read("b", unaborted())
  ).rejects.toMatchObject({ code: "too-large" });
  expect(requests.map(({ alias }) => alias)).toEqual(["binding", "read"]);
});

it("stops reading once aborted", async () => {
  const controller = new AbortController();
  const { requests, transport } = entry("abcdefghij");
  const request = transport.request.bind(transport);
  transport.request = async (alias, input, abort) => {
    const answer = await request(alias, input, abort);
    if (alias === "read") {
      controller.abort();
    }
    return answer;
  };
  await expect(
    new ArtifactWorkbookHost(transport).read("b", controller.signal)
  ).rejects.toThrow();
  expect(requests.filter(({ alias }) => alias === "read")).toHaveLength(1);
});

it("resumes a dropped watch after the last version it reported", async () => {
  const queries: string[] = [];
  const event: WatchEvent = {
    contentId: "content",
    entry: { digest: "d2" },
    kind: "change",
  };
  const transport: ArtifactTransport = {
    request: () => Promise.reject(new Error("not requested")),
    watch: async (query) => {
      queries.push(query.toString());
      return new Response(`data: ${JSON.stringify(event)}\n\n`);
    },
  };
  const controller = new AbortController();
  const events = new ArtifactWorkbookHost(transport, {
    reconnectDelay: () => Promise.resolve(),
  })
    .watch("b", { contentId: "content", digest: "d1" }, controller.signal)
    [Symbol.asyncIterator]();
  expect((await events.next()).value).toEqual(event);
  const second = await events.next();
  expect(second.value).toEqual(event);
  expect(queries).toEqual([
    "binding=b&contentId=content&digest=d1",
    "binding=b&contentId=content&digest=d2",
  ]);
  controller.abort();
  expect((await events.next()).done).toBe(true);
});

it("explains a save whose answer was too large using structured GatewayRelayError.code", async () => {
  const transport: ArtifactTransport = {
    request: () =>
      Promise.reject(
        new GatewayRelayError("capacity-exceeded", "Response exceeded cap")
      ),
    watch: () => Promise.reject(new Error("not watched")),
  };
  await expect(
    new ArtifactWorkbookHost(transport).save("b", "d1", "{}", unaborted())
  ).rejects.toThrow("The version saved elsewhere may be too large for Sheets");
});

it("retains the same request ID across uncertain retries for save (with retry: true), create, and createCopy", async () => {
  const calls: { alias: string; input: Record<string, unknown> }[] = [];
  let failSaveOnce = true;
  let failCreateOnce = true;
  let failCopyOnce = true;

  const transport: ArtifactTransport = {
    async request(alias, input) {
      const payload = input as Record<string, unknown>;
      calls.push({ alias, input: payload });
      if (alias === "save") {
        if (failSaveOnce) {
          failSaveOnce = false;
          throw new GatewayRelayError("transport-closed", "connection dropped");
        }
        return { digest: "d2", kind: "saved" };
      }
      if (alias === "create") {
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
      }
      throw new Error(`Unexpected alias ${alias}`);
    },
    watch: () => Promise.reject(new Error("not watched")),
  };

  const host = new ArtifactWorkbookHost(transport);

  await expect(
    host.save("b", "d1", '{"v":1}', unaborted(), "c1")
  ).rejects.toMatchObject({ code: "transport-closed" });
  const saved = await host.save("b", "d1", '{"v":1}', unaborted(), "c1");
  expect(saved).toEqual({ digest: "d2", kind: "saved" });

  const saveCalls = calls.filter((c) => c.alias === "save");
  expect(saveCalls).toHaveLength(2);
  expect(saveCalls[0]?.input.retry).toBeUndefined();
  expect(saveCalls[1]?.input.retry).toBe(true);
  expect(saveCalls[1]?.input.request).toBe(saveCalls[0]?.input.request);

  await expect(host.create('{"blank":true}', unaborted())).rejects.toThrow(
    "network reset"
  );
  expect(await host.create('{"blank":true}', unaborted())).toBe("bind-new");

  const createCalls = calls.filter(
    (c) => c.alias === "create" && c.input.name === "Untitled workbook"
  );
  expect(createCalls).toHaveLength(2);
  expect(createCalls[1]?.input.request).toBe(createCalls[0]?.input.request);

  await expect(
    host.createCopy("Budget Copy", '{"copy":true}', unaborted())
  ).rejects.toMatchObject({ code: "uncertain" });
  const copied = await host.createCopy(
    "Budget Copy",
    '{"copy":true}',
    unaborted()
  );
  expect(copied).toMatchObject({ artifactId: "art-new", name: "Budget Copy" });

  const copyCalls = calls.filter(
    (c) => c.alias === "create" && c.input.name === "Budget Copy"
  );
  expect(copyCalls).toHaveLength(2);
  expect(copyCalls[1]?.input.request).toBe(copyCalls[0]?.input.request);
});

it("paginates listReferences across all cursors and verifies digest consistency in readReference", async () => {
  const listCursors: Array<string | undefined> = [];
  const readDigests = ["r1", "r2", "r2", "r2"];
  const text = "abcdefgh";
  const bytes = new TextEncoder().encode(text);

  const transport: ArtifactTransport = {
    async request(alias, input) {
      const payload = input as Record<string, unknown>;
      if (alias === "files") {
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
      }
      if (alias === "read") {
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
      }
      throw new Error(`Unexpected alias ${alias}`);
    },
    watch: () => Promise.reject(new Error("not watched")),
  };

  const host = new ArtifactWorkbookHost(transport);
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
  vi.restoreAllMocks();
});
