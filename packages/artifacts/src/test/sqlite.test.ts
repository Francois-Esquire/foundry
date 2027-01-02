import { utimes } from "node:fs/promises";
import { join } from "node:path";
import {
  type Artifact,
  type ArtifactId,
  Artifacts,
  artifactIdSchema,
  type Blob,
  type BlobId,
  type Content,
  type ContentId,
  StaleContentError,
} from "@foundry/artifacts";
import { blobFiles } from "@foundry/artifacts/node";
import type { ArtifactStoreWrite } from "@foundry/artifacts/store";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  type ArtifactDatabase,
  pruneOrphanBlobFiles,
  SqliteArtifactStore,
} from "@foundry/artifacts/store/sqlite";
import {
  artifactBlobs,
  artifactContentBlobs,
  artifactContents,
  artifacts as artifactRows,
} from "@foundry/artifacts/store/tables";
import { INITIAL_REVISION } from "@foundry/lib/revision";
import { SQLITE_D1_MAX_PARAMETERS } from "@foundry/lib/sqlite";
import {
  type ChildScript,
  execInAnotherProcess,
  startLibsqlWriter,
  tempDir,
} from "@foundry/lib/testing";
import { eq, sql } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { describe, expect, test } from "vitest";
import { required } from "./helpers/required";
import { libsqlDatabases } from "./helpers/sqlite";
import {
  decoded,
  gated,
  publishedFiles,
  referencedFiles,
  stagedFiles,
} from "./helpers/staging";

const AT = Date.UTC(2026, 0, 1, 0, 0, 0, 0);
const DIGEST = "a".repeat(64);
const LOCKED = /SQLITE_BUSY|locked|busy/i;
const HELD = /SQLITE_BUSY|locked|TRANSACTION_ACTIVE|single connection/i;
const TEXT_REFUSAL = "text holding U+0000 or a lone surrogate";
const REFUSED_RECOVER = "cannot recover over a store whose commits a host";
const ROLLED_BACK = "host rolled back";
const READS_BLOBS = /^select .* from "artifact_blobs"/;

const memory = libsqlDatabases("memory");
const files = libsqlDatabases("file");
const scratch = () => tempDir("artifact-sqlite-");

const artifactId = (value: string) => value as ArtifactId;
const contentId = (value: string) => value as ContentId;
const blobId = (value: string) => value as BlobId;

const UNSTORABLE: readonly [string, (plain: string) => string][] = [
  ["U+0000", (plain) => `${plain}\u0000tail`],
  ["a lone high surrogate", (plain) => `${plain}\uD800`],
  ["a lone low surrogate", (plain) => `\uDC00${plain}`],
];

function artifactRecord(id: string, fields: Partial<Artifact> = {}): Artifact {
  return {
    archivedAt: null,
    contentId: null,
    createdAt: AT,
    id: artifactId(id),
    metadata: {},
    name: id,
    publishedAt: null,
    status: "draft",
    type: "text/plain",
    updatedAt: AT,
    ...fields,
  };
}

function contentRecord(
  id: string,
  owner: string,
  fields: Partial<Content> = {}
): Content {
  return {
    artifactId: artifactId(owner),
    createdAt: AT,
    digest: DIGEST,
    frozenAt: null,
    id: contentId(id),
    metadata: {},
    revision: INITIAL_REVISION,
    state: "ready",
    tag: null,
    tree: {},
    updatedAt: AT,
    ...fields,
  };
}

function inlineBlob(id: string, fields: Partial<Blob> = {}): Blob {
  return {
    byteLength: 1,
    bytes: new Uint8Array([1]),
    createdAt: AT,
    digest: DIGEST,
    id: blobId(id),
    ...fields,
  } as Blob;
}

function fileNode(blob: string) {
  return {
    blob: blobId(blob),
    bytes: 1,
    digest: DIGEST,
    mime: null,
    type: "file",
  } as const;
}

async function everything(store: SqliteArtifactStore) {
  return {
    artifacts: (
      await store.listArtifacts({ includeArchived: true, limit: 1e4 })
    ).artifacts,
    blobs: await store.listBlobs(),
    contents: await store.listContents(),
  };
}

const NOTHING = { artifacts: [], blobs: [], contents: [] };

const failure = (attempt: Promise<unknown>) =>
  attempt.then(
    () => "landed",
    (error: unknown) => String(error)
  );

const changes = sqliteTable("changes", {
  ids: text("ids", { mode: "json" }).$type<readonly string[]>().notNull(),
});

async function withChanges(options?: Parameters<typeof memory.open>[0]) {
  const database = await memory.open(options);
  await database.run(sql`CREATE TABLE "changes" ("ids" text NOT NULL)`);
  return database;
}

function insertArtifact(id: string): string {
  const units = (value: string) =>
    [...value]
      .map((unit) => `${unit.charCodeAt(0).toString(16).padStart(4, "0")},`)
      .join("");
  const order = [...id]
    .map((unit) => unit.charCodeAt(0).toString(16).padStart(4, "0"))
    .join("");
  const textUnits = [id, "text/plain", id].map(units).join("|");
  return `INSERT INTO artifacts (archived_at, content_id, created_at, id, id_lower, id_order, metadata, name, name_lower, published_at, scope, status, text_units, type, type_lower, updated_at)
    VALUES (NULL, NULL, ${AT}, '${id}', '${id}', x'${order}', '{}', '${id}', '${id}', NULL, 's', 'draft', '${textUnits}', 'text/plain', 'text/plain', ${AT})`;
}

function textRefusals(
  bad: (plain: string) => string
): [ArtifactStoreWrite, string][] {
  const kept = artifactRecord("kept");
  const version = contentRecord("c", "kept");
  const sourced = { byteLength: 1, createdAt: AT, digest: DIGEST };
  return [
    [{ putArtifacts: [{ ...kept, name: bad("n") }] }, "putArtifacts[0].name"],
    [
      { putArtifacts: [kept, { ...kept, id: artifactId(bad("id")) }] },
      "putArtifacts[1].id",
    ],
    [{ putArtifacts: [{ ...kept, type: bad("t") }] }, "putArtifacts[0].type"],
    [
      { putArtifacts: [{ ...kept, contentId: contentId(bad("c")) }] },
      "putArtifacts[0].contentId",
    ],
    [{ putContents: [{ ...version, tag: bad("v") }] }, "putContents[0].tag"],
    [
      { putContents: [{ ...version, artifactId: artifactId(bad("a")) }] },
      "putContents[0].artifactId",
    ],
    [
      { putContents: [{ ...version, digest: bad(DIGEST) }] },
      "putContents[0].digest",
    ],
    [
      { putContents: [{ ...version, tree: { "a.txt": fileNode(bad("b")) } }] },
      'putContents[0].tree["a.txt"].blob',
    ],
    [
      {
        putContents: [
          {
            ...version,
            tree: {
              "ext.txt": {
                bytes: 1,
                digest: DIGEST,
                file: bad("/ext/path"),
                mime: null,
                type: "file",
              },
            },
          },
        ],
      },
      'putContents[0].tree["ext.txt"].file',
    ],
    [
      { putBlobs: [{ ...inlineBlob("b"), id: blobId(bad("b")) }] },
      "putBlobs[0].id",
    ],
    [
      { putBlobs: [{ ...sourced, id: blobId("p"), path: bad("p") }] },
      "putBlobs[0].path",
    ],
    [
      {
        putBlobs: [
          {
            ...sourced,
            chunks: [blobId("x"), blobId(bad("y"))],
            id: blobId("m"),
          },
        ],
      },
      "putBlobs[0].chunks[1]",
    ],
  ];
}

function jsonRefusals(): [string, ArtifactStoreWrite, string][] {
  const kept = artifactRecord("kept");
  const deep = (value: unknown) =>
    ({ list: [1, { deep: value }] }) as unknown as Artifact["metadata"];
  const values: [unknown, string][] = [
    [-0, "-0"],
    [Number.NaN, "NaN"],
    [Number.POSITIVE_INFINITY, "Infinity"],
    [undefined, "a value of type undefined"],
    [10n, "a value of type bigint"],
    [new Date(0), "an object that is not plain"],
    [new Map(), "an object that is not plain"],
  ];
  // biome-ignore lint/suspicious/noSparseArray: The hole is what this refuses.
  const holes = { list: [1, , 3] } as unknown as Artifact["metadata"];
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  return [
    ...values.flatMap(
      ([value, what]): [string, ArtifactStoreWrite, string][] => [
        [
          `${what} in Artifact metadata`,
          { putArtifacts: [{ ...kept, metadata: deep(value) }] },
          `cannot store putArtifacts[0].metadata.list[1].deep: ${what}`,
        ],
        [
          `${what} in Content metadata`,
          {
            putContents: [
              contentRecord("c", "kept", { metadata: deep(value) }),
            ],
          },
          `cannot store putContents[0].metadata.list[1].deep: ${what}`,
        ],
      ]
    ),
    [
      "an array hole",
      { putArtifacts: [{ ...kept, metadata: holes }] },
      "cannot store putArtifacts[0].metadata.list: an array with holes",
    ],
    [
      "a cycle",
      { putArtifacts: [{ ...kept, metadata: cycle as Artifact["metadata"] }] },
      "cannot store putArtifacts[0].metadata.self: a circular reference",
    ],
    [
      "a key that is no identifier",
      {
        putArtifacts: [
          {
            ...kept,
            metadata: { "two words": Number.NaN } as Artifact["metadata"],
          },
        ],
      },
      'cannot store putArtifacts[0].metadata["two words"]: NaN',
    ],
    [
      "a -0 file size in a tree",
      {
        putContents: [
          contentRecord("c", "kept", {
            tree: { "a.txt": { ...fileNode("b"), bytes: -0 } },
          }),
        ],
      },
      'cannot store putContents[0].tree["a.txt"].bytes: -0',
    ],
  ];
}

function recordRefusals(): [string, ArtifactStoreWrite, string][] {
  const kept = artifactRecord("kept");
  const throwing = Object.defineProperty({ ...kept }, "name", {
    enumerable: true,
    get() {
      throw new Error("unreadable name");
    },
  });
  const blob = (fields: Record<string, unknown>) => ({
    putBlobs: [inlineBlob("b", fields as Partial<Blob>)],
  });
  return [
    [
      "a -0 byte length",
      blob({ byteLength: -0 }),
      "cannot store putBlobs[0].byteLength: SQLite keeps",
    ],
    [
      "an unsafe integer",
      blob({ byteLength: 2 ** 53 }),
      "cannot store putBlobs[0].byteLength: SQLite keeps",
    ],
    [
      "an invalid blob time",
      blob({ createdAt: Number.NaN }),
      "cannot store putBlobs[0].createdAt:",
    ],
    [
      "two sources",
      blob({ path: "objects/x" }),
      "cannot store putBlobs[0]: a blob row holds exactly one of bytes, path and chunks",
    ],
    [
      "a source key holding undefined",
      blob({ path: undefined }),
      "cannot store putBlobs[0]: its path key holds undefined",
    ],
    [
      "an invalid Artifact time",
      { putArtifacts: [artifactRecord("a", { publishedAt: Number.NaN })] },
      "cannot store putArtifacts[0].publishedAt:",
    ],
    [
      "an invalid Content time",
      { putContents: [contentRecord("c", "a", { frozenAt: Number.NaN })] },
      "cannot store putContents[0].frozenAt:",
    ],
    [
      "a field that throws when read",
      { deleteArtifacts: [kept.id], putArtifacts: [throwing] },
      "unreadable name",
    ],
  ];
}

describe("SqliteArtifactStore", () => {
  test("refuses a scope it cannot store, and takes the host's durability over a host transaction", async () => {
    const database = await memory.open();
    for (const scope of ["", ...UNSTORABLE.map(([, bad]) => bad("scope"))]) {
      expect(
        () => new SqliteArtifactStore({ database, scope }),
        `scope ${JSON.stringify(scope)}`
      ).toThrow(RangeError);
    }
    expect(
      new SqliteArtifactStore({ database, scope: "s" }).durability,
      "over a database"
    ).toBe("commit");
    expect(
      new SqliteArtifactStore({ database, durability: "host", scope: "s" })
        .durability,
      "declared host"
    ).toBe("host");
    await database.transaction(async (transaction) => {
      expect(
        new SqliteArtifactStore({ database: transaction, scope: "s" })
          .durability,
        "over a host transaction"
      ).toBe("host");
      expect(
        () =>
          new SqliteArtifactStore({
            database: transaction,
            durability: "commit",
            scope: "s",
          }),
        "declared durable over a host transaction"
      ).toThrow(RangeError);
      await transaction.transaction(async (nested: ArtifactDatabase) => {
        expect(
          new SqliteArtifactStore({ database: nested, scope: "s" }).durability,
          "over a nested transaction"
        ).toBe("host");
      });
    });
  });

  test("refuses, before writing anything, a write SQLite would not give back as written, naming the field", async () => {
    const store = new SqliteArtifactStore({
      database: await memory.open(),
      scope: "s",
    });
    const kept = artifactRecord("kept");
    await store.commit({ putArtifacts: [kept] });
    const before = await everything(store);
    const refusals: [string, ArtifactStoreWrite, string][] = [
      ...UNSTORABLE.flatMap(([kind, bad]) =>
        textRefusals(bad).map(
          ([write, field]): [string, ArtifactStoreWrite, string] => [
            `${field} holding ${kind}`,
            write,
            `cannot store ${field}: ${TEXT_REFUSAL}`,
          ]
        )
      ),
      ...jsonRefusals(),
      ...recordRefusals(),
    ];
    for (const [name, write, message] of refusals) {
      await expect(store.commit(write), name).rejects.toThrow(message);
      await expect(
        store.transaction((view) => view.commit(write)),
        `${name} in a transaction`
      ).rejects.toThrow(message);
    }
    for (const [kind, value] of [
      ["a function", () => undefined],
      ["a symbol", Symbol("s")],
    ] as const) {
      const write = {
        putArtifacts: [
          artifactRecord("a", {
            metadata: { deep: value } as unknown as Artifact["metadata"],
          }),
        ],
      };
      const memoryRefusal = await new MemoryArtifactStore()
        .commit(write)
        .catch((error: unknown) => (error as Error).name);
      await expect(store.commit(write), kind).rejects.toMatchObject({
        name: memoryRefusal,
      });
    }
    expect(await everything(store), "after every refusal").toEqual(before);

    const [, surrogate] = required(UNSTORABLE[1]);
    const json = contentRecord("json", "kept", {
      metadata: { note: surrogate("m") },
      tree: {
        [surrogate("path")]: { target: surrogate("target"), type: "symlink" },
      },
    });
    await store.commit({
      putArtifacts: [{ ...kept, metadata: { note: surrogate("a") } }],
      putContents: [json],
    });
    expect(await store.getContent(json.id), "JSON holding such text").toEqual(
      json
    );
    expect(
      (await store.getArtifact(kept.id))?.metadata,
      "Artifact metadata holding such text"
    ).toEqual({ note: surrogate("a") });
  });

  test("reads and deletes nothing by a key holding text it cannot store, yet finds a Content by such a session", async () => {
    for (const [kind, bad] of UNSTORABLE) {
      const store = new SqliteArtifactStore({
        database: await memory.open(),
        scope: "s",
      });
      const names = ["�", "", "x"];
      const session = { messageId: "m", sessionId: bad("session") };
      const looked = contentRecord("looked", "x", {
        createdAt: AT + 1,
        metadata: session,
      });
      await store.commit({
        putArtifacts: names.map((name) =>
          artifactRecord(name === "" ? "empty" : name, {
            id: artifactId(name),
            type: name,
          })
        ),
        putBlobs: names.map((name) => ({
          byteLength: 1,
          createdAt: AT,
          digest: name,
          id: blobId(name),
          path: name,
        })),
        putContents: [
          ...names.map((name) => ({
            ...contentRecord(name, name, { tag: name }),
            tree: { "a.txt": fileNode(name) },
          })),
          looked,
        ],
      });
      const before = await everything(store);
      for (const key of [bad("x").slice(0, 2), bad("")]) {
        const at = `${kind}: ${JSON.stringify(key)}`;
        const reads: [string, () => Promise<unknown>, unknown][] = [
          ["getArtifact", () => store.getArtifact(artifactId(key)), null],
          ["getContent", () => store.getContent(contentId(key)), null],
          ["getBlob", () => store.getBlob(blobId(key)), null],
          ["getBlobByPath", () => store.getBlobByPath(key), null],
          ["findBlobs", () => store.findBlobs(key), []],
          [
            "findReferences",
            () => store.findReferences(blobId(key)),
            { blobIds: [], contentIds: [] },
          ],
          ["listContents", () => store.listContents(artifactId(key)), []],
          [
            "listArtifacts by type",
            () =>
              store.listArtifacts({
                includeArchived: true,
                limit: 10,
                type: key,
              }),
            { artifacts: [], total: 0 },
          ],
          [
            "getContentByTag of the Artifact",
            () => store.getContentByTag(artifactId(key), "x"),
            null,
          ],
          [
            "getContentByTag by the tag",
            () => store.getContentByTag(artifactId("x"), key),
            null,
          ],
          [
            "getContentByLookup of the Artifact",
            () => store.getContentByLookup(artifactId(key), session),
            null,
          ],
          [
            "listBlobsPage after it",
            () => store.listBlobsPage({ cursor: blobId(key), limit: 10 }),
            { items: [] },
          ],
          [
            "listContentsPage of it",
            () => store.listContentsPage({ artifactId: artifactId(key) }),
            { items: [] },
          ],
          [
            "listContentsPage after it",
            () => store.listContentsPage({ cursor: contentId(key) }),
            { items: [] },
          ],
          [
            "listContentsPage in its state",
            () =>
              store.listContentsPage({
                state: [key as Content["state"]],
              }),
            { items: [] },
          ],
        ];
        for (const [read, run, expected] of reads) {
          expect(await run(), `${read}, ${at}`).toEqual(expected);
        }
        await store.commit({
          deleteArtifacts: [artifactId(key)],
          deleteBlobs: [blobId(key)],
          deleteContents: [contentId(key)],
        });
        expect(await everything(store), `after deleting, ${at}`).toEqual(
          before
        );
      }
      expect(
        await store.listArtifacts({ limit: 10, text: "a\u0000" }),
        `listArtifacts by text holding U+0000, ${kind}`
      ).toEqual({ artifacts: [], total: 0 });
      expect(
        await store.getContentByLookup(artifactId("x"), session),
        `getContentByLookup by a session holding ${kind}`
      ).toEqual(looked);
      expect(
        await store.getContentByLookup(artifactId("x"), {
          messageId: "m",
          sessionId: 1 as unknown as string,
        }),
        `getContentByLookup by a session that is no string, ${kind}`
      ).toBeNull();
      expect(
        await store.getContentByLookup(artifactId("x"), {
          ...session,
          messageId: "another",
        }),
        `getContentByLookup by a session holding ${kind} for another message`
      ).toBeNull();
    }
  });

  test("runs onCommit inside the commit, after the store's statements, with the whole write, and refuses a call into its own store from it", async () => {
    const database = await withChanges();
    const seen: {
      readonly rows: number;
      readonly write: ArtifactStoreWrite;
    }[] = [];
    const refusals: string[] = [];
    let store: SqliteArtifactStore | undefined;
    store = new SqliteArtifactStore({
      database,
      onCommit: async (transaction, write) => {
        const outer = required(store);
        const calls: (() => Promise<unknown>)[] = [
          () => outer.getArtifact(artifactId("a")),
          () => outer.listArtifacts({ limit: 1 }),
          () => outer.listBlobs(),
          () => outer.commit({}),
          () => outer.transaction(() => Promise.resolve()),
        ];
        for (const call of calls) {
          refusals.push(
            await call().then(
              () => "resolved",
              (error: unknown) => String(error)
            )
          );
        }
        const rows = await transaction
          .select()
          .from(artifactRows)
          .where(eq(artifactRows.scope, "host"));
        seen.push({ rows: rows.length, write });
        await transaction
          .insert(changes)
          .values({ ids: (write.putArtifacts ?? []).map((row) => row.id) });
      },
      scope: "host",
    });
    const created = await new Artifacts({ store }).create({
      name: "A",
      type: "text/plain",
    });

    expect(refusals, "calls into its own store").toHaveLength(5);
    for (const refusal of refusals) {
      expect(refusal, "a call into its own store").toContain(
        "ReentrantCallError"
      );
      expect(refusal, "the refusal names the way out").toContain(
        "the transaction passed to onCommit"
      );
    }
    expect(
      seen.map((entry) => entry.rows),
      "rows onCommit sees"
    ).toEqual([1]);
    expect(seen[0]?.write.putArtifacts, "the write onCommit gets").toEqual([
      expect.objectContaining({ id: created.id }),
    ]);
    expect(await database.select().from(changes), "the host's row").toEqual([
      { ids: [created.id] },
    ]);
    expect(
      (await store.getArtifact(created.id))?.name,
      "the commit landed"
    ).toBe("A");
  });

  test("rolls back the store's statements and the host's own when onCommit throws, and Artifacts removes the files it published", async () => {
    const database = await withChanges();
    const blobs = await scratch();
    const store = new SqliteArtifactStore({
      database,
      onCommit: async (transaction) => {
        await transaction.insert(changes).values({ ids: [] });
        throw new Error("host refused");
      },
      scope: "host",
    });

    await expect(
      new Artifacts({ files: blobFiles(blobs), store }).create({
        entries: { "a.txt": { bytes: "kept?" } },
        name: "A",
        type: "text/plain",
      }),
      "the refused create"
    ).rejects.toThrow("host refused");
    expect(await everything(store), "the store's rows").toEqual(NOTHING);
    expect(await database.select().from(changes), "the host's rows").toEqual(
      []
    );
    expect(await publishedFiles(blobs), "published files").toEqual([]);
  });

  test("keeps its own copy of a write: its rows and onCommit's write are as they stood at the call", async () => {
    let change: () => void = () => undefined;
    const received: ArtifactStoreWrite[] = [];
    const store = new SqliteArtifactStore({
      database: await memory.open({
        onQuery: (query) => {
          if (query.startsWith('delete from "artifact_content_blobs"')) {
            change();
          }
        },
      }),
      onCommit: (_transaction, write) => {
        received.push(write);
        return Promise.resolve();
      },
      scope: "s",
    });
    const version = contentRecord("c", "a", { tree: { f: fileNode("old") } });
    const changing = { putContents: [version] };
    change = () => {
      Object.assign(version.tree.f ?? {}, { blob: blobId("new") });
    };
    await store.commit(changing);
    change = () => undefined;

    expect(
      (await store.getContent(version.id))?.tree,
      "rows changed mid-run"
    ).toEqual({ f: fileNode("old") });
    expect(
      await store.findReferences(blobId("old")),
      "references of the blob written"
    ).toEqual({ blobIds: [], contentIds: [version.id] });
    expect(
      await store.findReferences(blobId("new")),
      "references of the blob changed in"
    ).toEqual({ blobIds: [], contentIds: [] });

    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const running = store.transaction(async () => {
      entered.resolve();
      await held.promise;
    });
    await entered.promise;
    const queued = artifactRecord("queued", { metadata: { list: ["x"] } });
    const queuedWrite = { putArtifacts: [queued] };
    const landing = store.commit(queuedWrite);
    Object.assign(queued, { name: "changed" });
    (queued.metadata.list as string[]).push("changed");
    held.resolve();
    await Promise.all([running, landing]);
    const viewed = artifactRecord("viewed");
    const viewedWrite = { putArtifacts: [viewed] };
    await store.transaction(async (view) => {
      const committed = view.commit(viewedWrite);
      Object.assign(viewed, { name: "changed" });
      await committed;
    });

    expect(
      received.slice(1).map((write) => write.putArtifacts),
      "onCommit's writes"
    ).toEqual([
      [artifactRecord("queued", { metadata: { list: ["x"] } })],
      [artifactRecord("viewed")],
    ]);
    expect(received[1], "a queued commit's write").not.toBe(queuedWrite);
    expect(received[2], "a view commit's write").not.toBe(viewedWrite);
    expect(
      (await store.listArtifacts({ limit: 10 })).artifacts,
      "rows of the queued and view commits"
    ).toEqual([
      artifactRecord("queued", { metadata: { list: ["x"] } }),
      artifactRecord("viewed"),
    ]);
  });

  test("a commit that fails as it runs, or finds the file busy, lands nothing and leaves no file its records do not name", async () => {
    const database = await files.open();
    const blobs = await scratch();
    const faults: {
      put: string | undefined;
      thenUnreadable: boolean;
      unreadable: boolean;
    } = { put: undefined, thenUnreadable: false, unreadable: false };
    const storeDatabase = files.connect(database, {
      onQuery: (query) => {
        if (faults.put !== undefined && query.startsWith(faults.put)) {
          faults.put = undefined;
          faults.unreadable = faults.thenUnreadable;
          throw new Error("put failed");
        }
        if (faults.unreadable && READS_BLOBS.test(query)) {
          throw new Error("blob table unreadable");
        }
      },
    });
    const store = new SqliteArtifactStore({
      database: storeDatabase,
      scope: "s",
    });
    const artifacts = new Artifacts({ files: blobFiles(blobs), store });
    const create = (id: ArtifactId, entry = "kept") =>
      artifacts.create({
        entries: { "a.txt": { bytes: entry } },
        id,
        name: "Notes",
        type: "text/plain",
      });
    const fresh = () => artifactIdSchema.parse(crypto.randomUUID());
    const settled = async (stage: string) => {
      expect(await stagedFiles(blobs), `${stage}: staged files`).toEqual([]);
      expect(await publishedFiles(blobs), `${stage}: published files`).toEqual(
        await referencedFiles(store)
      );
    };

    const landed = fresh();
    faults.put = 'insert into "artifact_blobs"';
    expect(await failure(create(landed)), "blob put fails").toContain(
      "put failed"
    );
    expect(await artifacts.get(landed), "after the blob put").toBeNull();
    await settled("blob put fails");
    await create(landed);
    expect(await publishedFiles(blobs), "once it lands").toHaveLength(1);

    const reader = await files
      .client(files.connect(database))
      .transaction("read");
    await reader.execute("SELECT count(*) FROM artifacts");
    const atCommit = fresh();
    expect(await failure(create(atCommit, "c")), "busy at COMMIT").toMatch(
      LOCKED
    );
    reader.close();
    expect(await artifacts.get(atCommit), "after busy at COMMIT").toBeNull();
    await settled("busy at COMMIT");

    const unread = fresh();
    faults.put = 'insert into "artifact_blobs"';
    faults.thenUnreadable = true;
    expect(await failure(create(unread, "u")), "read-back fails").toContain(
      "put failed"
    );
    expect(
      await publishedFiles(blobs),
      "a file kept when the read-back fails"
    ).toHaveLength(2);
    faults.thenUnreadable = false;
    faults.unreadable = false;
    expect(await artifacts.get(unread), "after the read-back").toBeNull();
    await pruneOrphanBlobFiles({
      database: storeDatabase,
      files: blobFiles(blobs),
    });
    await settled("recovered");

    const before = await everything(store);
    const version = required(before.contents[0]);
    faults.put = 'insert into "artifacts"';
    await expect(
      store.commit({
        deleteBlobs: before.blobs.map((blob) => blob.id),
        deleteContents: [version.id],
        putArtifacts: [artifactRecord("new")],
      }),
      "a put after deletes"
    ).rejects.toThrow("put failed");
    expect(await everything(store), "the deletes rolled back").toEqual(before);

    await store.transaction(async (view) => {
      await view.commit({ putArtifacts: [artifactRecord("first")] });
      faults.put = 'insert into "artifacts"';
      await expect(
        view.commit({
          deleteContents: [version.id],
          putArtifacts: [artifactRecord("lost")],
        }),
        "a view commit that fails"
      ).rejects.toThrow("put failed");
      expect(
        await view.getContent(version.id),
        "the failed view commit's delete"
      ).toEqual(version);
      await view.commit({ putArtifacts: [artifactRecord("last")] });
    });
    expect(
      (await store.listArtifacts({ limit: 10 })).artifacts.map((row) => row.id),
      "a transaction keeps the commits around a caught failure"
    ).toEqual(["first", "last", landed]);

    const writer = await files
      .client(files.connect(database))
      .transaction("write");
    const atBegin = fresh();
    expect(await failure(create(atBegin, "b")), "busy at BEGIN").toMatch(
      LOCKED
    );
    writer.close();
    expect(
      await new SqliteArtifactStore({
        database: files.connect(database),
        scope: "s",
      }).getArtifact(atBegin),
      "after busy at BEGIN"
    ).toBeNull();
    await settled("busy at BEGIN");
  });

  test("a streamed change that finds the file busy at BEGIN, after its check and its staging, publishes nothing", async () => {
    const database = await files.open();
    const blobs = await scratch();
    const artifacts = new Artifacts({
      files: blobFiles(blobs),
      store: new SqliteArtifactStore({ database, scope: "s" }),
    });
    const streamed = gated(
      [new TextEncoder().encode("first ")],
      [new TextEncoder().encode("last")]
    );
    const id = artifactIdSchema.parse(crypto.randomUUID());
    const staging = artifacts.create({
      entries: { "a.txt": { source: streamed.source } },
      id,
      name: "Streamed",
      type: "text/plain",
    });
    await streamed.waiting;
    const writer = await files
      .client(files.connect(database))
      .transaction("write");
    streamed.release();

    expect(await failure(staging), "busy at BEGIN").toMatch(LOCKED);
    writer.close();
    expect(await stagedFiles(blobs), "staged files").toEqual([]);
    expect(await publishedFiles(blobs), "published files").toEqual([]);
    expect(
      await new SqliteArtifactStore({
        database: files.connect(database),
        scope: "s",
      }).getArtifact(id),
      "the Artifact"
    ).toBeNull();
  });

  test.each([
    ["memory", memory],
    ["file", files],
  ] as const)(
    "a host transaction can be the database, so a commit joins it, and recover keeps what a rollback still reads (%s)",
    async (location, databases) => {
      const database = await databases.open();
      const blobs = await scratch();
      const sharedFiles = blobFiles(blobs);
      const durable = new Artifacts({
        files: sharedFiles,
        store: new SqliteArtifactStore({ database, scope: "s" }),
      });
      const created = await durable.create({
        entries: { "a.txt": { bytes: "before" } },
        name: "A",
        type: "text/plain",
      });
      const original = await publishedFiles(blobs);
      const read = async (artifacts: Artifacts = durable) => {
        const artifact = required(await artifacts.get(created.id));
        const file = await artifacts.readFile(
          required(artifact.contentId),
          "a.txt"
        );
        return decoded(required(file).blob);
      };
      const rewrite = (artifacts: Artifacts) =>
        artifacts.write({
          artifactId: created.id,
          changes: { put: { "a.txt": { bytes: "after" } } },
        });
      const elsewhere =
        location === "file"
          ? new Artifacts({
              files: sharedFiles,
              store: new SqliteArtifactStore({
                database: databases.connect(database),
                scope: "s",
              }),
            })
          : durable;
      const inHost = (
        outcome: "commit" | "rollback",
        work: (joined: Artifacts) => Promise<unknown>
      ) =>
        database
          .transaction(async (transaction) => {
            const joined = new Artifacts({
              files: sharedFiles,
              store: new SqliteArtifactStore({
                database: transaction,
                scope: "s",
              }),
            });
            await work(joined);
            if (outcome === "rollback") {
              throw new Error(ROLLED_BACK);
            }
          })
          .catch((error: unknown) => {
            if (!(error instanceof Error && error.message === ROLLED_BACK)) {
              throw error;
            }
          });

      await inHost("rollback", async (joined) => {
        await rewrite(joined);
        expect(await read(joined), "inside the host").toBe("after");
        await expect(
          joined.recover({ orphanGraceMs: 0 }),
          "recover inside the host"
        ).rejects.toThrow(REFUSED_RECOVER);
        await expect(
          elsewhere.recover({ pruneOrphanFiles: true }),
          "a durable recover while the host holds the lock"
        ).rejects.toThrow(HELD);
        expect(
          await publishedFiles(blobs),
          "files while the host holds the lock"
        ).toHaveLength(original.length + 1);
      });
      expect(await read(), "after the host rolled back").toBe("before");
      expect(
        await publishedFiles(blobs),
        "files after the host rolled back"
      ).toEqual(expect.arrayContaining(original));
      expect(
        await publishedFiles(blobs),
        "files after the host rolled back"
      ).toHaveLength(original.length + 1);
      await pruneOrphanBlobFiles({ database, files: sharedFiles });
      expect(
        await publishedFiles(blobs),
        "a later unscoped GC after a rollback"
      ).toEqual(original);

      await inHost("commit", rewrite);
      expect(
        await publishedFiles(blobs),
        "the retired file after the host committed"
      ).toEqual(expect.arrayContaining(original));
      await pruneOrphanBlobFiles({ database, files: sharedFiles });
      const after = await publishedFiles(blobs);
      expect(after, "a later recover after a commit").toHaveLength(1);
      expect(after, "the retired file reclaimed").not.toEqual(original);
      expect(await read(), "after the host committed").toBe("after");

      const first = required((await durable.get(created.id))?.content);
      const second = await durable.revise({
        artifactId: created.id,
        changes: { put: { "b.txt": { bytes: "second only" } } },
        contentId: first.id,
        expectedRevision: first.revision,
      });
      await durable.select({ artifactId: created.id, contentId: first.id });
      await inHost("rollback", async (joined) => {
        expect(
          (await joined.sweep({ olderThan: Date.now() + 60_000 })).contents,
          "a sweep inside the host"
        ).toBe(1);
        await joined.delete(created.id);
      });
      expect(
        decoded(required(await durable.readFile(second.id, "b.txt")).blob),
        "swept Content survives the rollback"
      ).toBe("second only");
      expect(await read(), "deleted Artifact survives the rollback").toBe(
        "after"
      );
    }
  );

  test("a file database keeps its records for the next connection", async () => {
    const first = await files.open();
    const created = await new Artifacts({
      store: new SqliteArtifactStore({ database: first, scope: "s" }),
    }).create({
      entries: { "a.txt": { bytes: "hello" } },
      name: "A",
      type: "text/plain",
    });
    const reopened = new Artifacts({
      store: new SqliteArtifactStore({
        database: await files.reopen(first),
        scope: "s",
      }),
    });

    expect(await reopened.get(created.id), "the Artifact").toEqual(created);
    const root = await reopened.readRoot(required(created.content).id);
    expect(decoded(root?.blob), "its bytes").toBe("hello");
  });

  test("writes, checks and deletes many rows within maxParameters (D1's 100 cap), giving back plain Uint8Array bytes", async () => {
    const parameters: number[] = [];
    const store = new SqliteArtifactStore({
      database: await memory.open({
        onQuery: (query) => parameters.push(query.split("?").length - 1),
      }),
      maxParameters: SQLITE_D1_MAX_PARAMETERS,
      scope: "d1",
    });
    const pad = (index: number) => String(index).padStart(3, "0");
    const records = Array.from({ length: 120 }, (_, index) =>
      artifactRecord(`a-${pad(index)}`)
    );
    const leaves = Array.from({ length: 120 }, (_, index) =>
      inlineBlob(`b-${pad(index)}`, {
        bytes: new Uint8Array([index, index + 1]),
      })
    );
    const manifest: Blob = {
      byteLength: 240,
      chunks: leaves.map((leaf) => leaf.id),
      createdAt: AT,
      digest: DIGEST,
      id: blobId("manifest"),
    };
    const versions = records.map((record, index) =>
      contentRecord(`c-${pad(index)}`, record.id, {
        tree: Object.fromEntries(
          leaves
            .slice(0, 3)
            .map((leaf) => [`${leaf.id}.bin`, fileNode(leaf.id)])
        ),
      })
    );

    await store.commit({
      putArtifacts: records,
      putBlobs: [...leaves, manifest],
      putContents: versions,
    });
    await store.commit({
      preconditions: {
        contentRevisions: Object.fromEntries(
          versions.map((version) => [version.id, version.revision])
        ),
      },
      putArtifacts: [artifactRecord("checked")],
    });
    expect(
      (await store.listArtifacts({ includeArchived: true, limit: 200 })).total,
      "Artifacts written"
    ).toBe(121);
    expect((await store.listContents()).length, "Contents written").toBe(120);
    const read = await store.getBlob(blobId("b-005"));
    expect(read?.bytes?.constructor, "bytes read back").toBe(Uint8Array);
    expect([...(read?.bytes ?? [])], "their values").toEqual([5, 6]);
    expect(await store.getBlob(manifest.id), "the manifest").toEqual(manifest);
    expect(
      (await store.findReferences(blobId("b-001"))).contentIds,
      "Contents naming a leaf"
    ).toHaveLength(120);

    await store.commit({
      deleteArtifacts: [
        ...records.map((record) => record.id),
        artifactId("checked"),
      ],
      deleteBlobs: [...leaves.map((leaf) => leaf.id), manifest.id],
      deleteContents: versions.map((version) => version.id),
    });
    expect(await everything(store), "after the deletes").toEqual(NOTHING);
    expect(
      await store.findReferences(blobId("b-001")),
      "references after the deletes"
    ).toEqual({ blobIds: [], contentIds: [] });
    expect(
      Math.max(...parameters),
      "the most parameters one statement bound"
    ).toBeLessThanOrEqual(SQLITE_D1_MAX_PARAMETERS);
    expect(
      Math.max(...parameters),
      "the most parameters one statement bound"
    ).toBeGreaterThan(SQLITE_D1_MAX_PARAMETERS / 2);
  });

  test("lands nothing from a commit whose preconditions no longer hold, naming the state it found", async () => {
    const store = new SqliteArtifactStore({
      database: await memory.open(),
      scope: "s",
    });
    const version = contentRecord("c1", "a", {
      revision: INITIAL_REVISION + 1,
      updatedAt: AT + 5,
    });
    await store.commit({
      putArtifacts: [
        artifactRecord("a", { contentId: version.id }),
        artifactRecord("b"),
      ],
      putContents: [version],
    });
    const before = await everything(store);
    const found = {
      contentId: version.id,
      revision: version.revision,
      updatedAt: version.updatedAt,
    };
    const none = { contentId: null, revision: null, updatedAt: null };
    const stale: [
      string,
      NonNullable<ArtifactStoreWrite["preconditions"]>,
      ArtifactId | null,
      unknown,
    ][] = [
      [
        "another Content selected",
        { artifactContentIds: { [artifactId("a")]: contentId("c0") } },
        artifactId("a"),
        found,
      ],
      [
        "no Content selected",
        { artifactContentIds: { [artifactId("b")]: version.id } },
        artifactId("b"),
        none,
      ],
      [
        "no such Artifact",
        { artifactContentIds: { [artifactId("missing")]: null } },
        artifactId("missing"),
        none,
      ],
      [
        "another revision",
        { contentRevisions: { [version.id]: INITIAL_REVISION } },
        artifactId("a"),
        found,
      ],
      [
        "no such Content",
        { contentRevisions: { [contentId("missing")]: INITIAL_REVISION } },
        null,
        none,
      ],
    ];
    for (const [name, preconditions, owner, current] of stale) {
      const error = await store
        .commit({ preconditions, putArtifacts: [artifactRecord("landed")] })
        .catch((caught: unknown) => caught);
      expect(error, name).toBeInstanceOf(StaleContentError);
      expect(error, `${name}: what it found`).toMatchObject({
        artifactId: owner,
        current,
      });
    }
    expect(await everything(store), "after every stale commit").toEqual(before);
  });

  test("lists without counting when exactTotal is false, paging by cursor", async () => {
    const store = new SqliteArtifactStore({
      database: await memory.open(),
      exactTotal: false,
      scope: "s",
    });
    let tick = AT;
    const artifacts = new Artifacts({
      clock: () => {
        tick += 1000;
        return tick;
      },
      store,
    });
    const one = await artifacts.create({ name: "doc-1", type: "doc" });
    const two = await artifacts.create({ name: "doc-2", type: "doc" });
    await artifacts.create({ name: "other", type: "text/plain" });

    const first = await artifacts.list({ limit: 1, type: "doc" });
    expect(first.total, "the total").toBeUndefined();
    expect(
      first.items.map((item) => item.id),
      "the first page"
    ).toEqual([one.id]);
    const second = await artifacts.list({
      cursor: required(first.nextCursor),
      limit: 1,
      type: "doc",
    });
    expect(
      second.items.map((item) => item.id),
      "the next page"
    ).toEqual([two.id]);
    expect(
      await store.listArtifacts({ limit: 10, text: "doc" }),
      "a store listing"
    ).toEqual({
      artifacts: [
        expect.objectContaining({ id: one.id }),
        expect.objectContaining({ id: two.id }),
      ],
    });
  });

  test("reads blob rows another writer put there, refusing one that holds no single source", async () => {
    const database = await memory.open();
    const base = {
      byteLength: 1,
      bytes: null,
      chunks: null,
      createdAt: AT,
      digest: DIGEST,
      path: null,
      scope: "s",
    } satisfies Omit<typeof artifactBlobs.$inferInsert, "id">;
    await database.insert(artifactBlobs).values([
      { ...base, bytes: new Uint8Array([7]), id: blobId("inline") },
      { ...base, id: blobId("backed"), path: "objects/backed" },
      { ...base, chunks: [blobId("inline")], id: blobId("chunked") },
      { ...base, id: blobId("none") },
      { ...base, chunks: [blobId("x")], id: blobId("both"), path: "objects/x" },
      {
        ...base,
        chunks: "x" as unknown as readonly BlobId[],
        id: blobId("listless"),
      },
    ]);
    const store = new SqliteArtifactStore({ database, scope: "s" });
    const common = { byteLength: 1, createdAt: AT, digest: DIGEST };

    expect(await store.getBlob(blobId("inline")), "inline bytes").toEqual({
      ...common,
      bytes: new Uint8Array([7]),
      id: blobId("inline"),
    });
    expect(
      await store.getBlobByPath("objects/backed"),
      "a backing path"
    ).toEqual({ ...common, id: blobId("backed"), path: "objects/backed" });
    expect(await store.getBlob(blobId("chunked")), "chunks").toEqual({
      ...common,
      chunks: [blobId("inline")],
      id: blobId("chunked"),
    });
    const faults: [string, string][] = [
      ["none", "none of bytes, path and chunks holds a value"],
      ["both", "path and chunks each hold a value, and a blob has one source"],
      ["listless", "chunks holds no list"],
    ];
    for (const [id, fault] of faults) {
      await expect(store.getBlob(blobId(id)), id).rejects.toThrow(
        `SqliteArtifactStore cannot read blob "${id}" in scope "s": ${fault}`
      );
    }
    await expect(store.findBlobs(DIGEST), "findBlobs").rejects.toThrow(
      "SqliteArtifactStore cannot read blob"
    );
  });
});

describe("SqliteArtifactStore against another connection or process", () => {
  test("lists one state: a commit cannot land between its count and its page", async () => {
    const database = await files.open();
    let attempted: string | undefined;
    const reader = files.connect(database, {
      onQuery: (query) => {
        if (
          attempted === undefined &&
          query.startsWith('select "archived_at"')
        ) {
          attempted = execInAnotherProcess(files.path(database), [
            insertArtifact("b"),
          ]);
        }
      },
    });
    await new SqliteArtifactStore({ database, scope: "s" }).commit({
      putArtifacts: [artifactRecord("a")],
    });

    const listing = await new SqliteArtifactStore({
      database: reader,
      scope: "s",
    }).listArtifacts({ limit: 10 });

    expect(attempted, "the other process's commit").toMatch(LOCKED);
    expect(listing, "the listing").toEqual({
      artifacts: [artifactRecord("a")],
      total: 1,
    });
  });

  test("holds off a second client in this process while a transaction runs, landing nothing of it", async () => {
    const database = await files.open();
    const store = new SqliteArtifactStore({ database, scope: "s" });
    const elsewhere = new SqliteArtifactStore({
      database: files.connect(database),
      scope: "s",
    });
    await store.commit({ putArtifacts: [artifactRecord("a")] });

    const outcome = await store.transaction(async (view) => {
      const refused = await elsewhere
        .commit({ putArtifacts: [artifactRecord("a", { name: "outside" })] })
        .then(
          () => "landed",
          (error: unknown) => String(error)
        );
      const after = await view.getArtifact(artifactId("a"));
      await view.commit({
        putArtifacts: [artifactRecord("a", { name: "inside" })],
      });
      return { after, refused };
    });

    expect(outcome.refused, "the second client").toContain("SQLITE_BUSY");
    expect(outcome.after, "inside the transaction").toEqual(
      artifactRecord("a")
    );
    expect(
      await elsewhere.getArtifact(artifactId("a")),
      "after the transaction"
    ).toEqual(artifactRecord("a", { name: "inside" }));
  });

  test("holds off another process's write while a transaction runs, which lands after it commits", async () => {
    const database = files.connect(await files.open(), { busyTimeout: 5000 });
    const store = new SqliteArtifactStore({ database, scope: "s" });
    await store.commit({ putArtifacts: [artifactRecord("a")] });
    let writer: ChildScript | undefined;

    try {
      const outcome = await store.transaction(async (view) => {
        writer = startLibsqlWriter(
          files.path(database),
          "UPDATE artifacts SET name = ?, name_lower = lower(?) WHERE scope = 's' AND id = 'a'",
          ["outside", "outside"]
        );
        const probe = await writer.line();
        const after = await view.getArtifact(artifactId("a"));
        await view.commit({
          putArtifacts: [artifactRecord("a", { name: "inside" })],
        });
        return { after, probe, writer };
      });

      expect(outcome.probe, "the other process's probe").toMatch(LOCKED);
      expect(outcome.after, "inside the transaction").toEqual(
        artifactRecord("a")
      );
      expect(await outcome.writer.line(), "the other process").toBe("written");
      await outcome.writer.exited();
      expect(
        (await store.getArtifact(artifactId("a")))?.name,
        "after both"
      ).toBe("outside");
    } finally {
      await writer?.stop();
    }
  });

  test("holds no lock while a streamed change's bytes arrive", async () => {
    const database = await files.open();
    const artifacts = new Artifacts({
      files: blobFiles(join(await scratch(), "blobs")),
      store: new SqliteArtifactStore({ database, scope: "s" }),
    });
    const streamed = gated(
      [new TextEncoder().encode("first ")],
      [new TextEncoder().encode("last")]
    );

    const created = artifacts.create({
      entries: { "a.txt": { source: streamed.source } },
      name: "Streamed",
      type: "text/plain",
    });
    await streamed.waiting;
    const meanwhile = execInAnotherProcess(files.path(database), [
      insertArtifact("other"),
    ]);
    streamed.release();
    const landed = await created;

    expect(meanwhile, "another process meanwhile").toBe("committed");
    const entry = await artifacts.readRoot(required(landed.content).id);
    expect(decoded(entry?.blob), "the streamed bytes").toBe("first last");
    expect((await artifacts.list({})).total, "both Artifacts").toBe(2);
  });

  test("shares one flat blob directory safely across scopes and prunes orphans unscoped across the database", async () => {
    const database = await memory.open();
    const blobs = await scratch();
    const sharedFiles = blobFiles(blobs);
    const scopeA = new Artifacts({
      files: sharedFiles,
      store: new SqliteArtifactStore({ database, scope: "scope-a" }),
    });
    const scopeB = new Artifacts({
      files: sharedFiles,
      store: new SqliteArtifactStore({ database, scope: "scope-b" }),
    });

    const a = await scopeA.create({
      entries: {
        "a.txt": { bytes: "alpha" },
        "ext.txt": { bytes: 5, digest: DIGEST, file: "/external/a.txt" },
      },
      name: "Alpha",
      type: "text/plain",
    });
    const b = await scopeB.create({
      entries: { "b.txt": { bytes: "beta" } },
      name: "Beta",
      type: "text/plain",
    });
    const orphanPath = await sharedFiles.publish(
      new TextEncoder().encode("orphan")
    );

    const contentBlobRows = await database.select().from(artifactContentBlobs);
    expect(
      contentBlobRows,
      "artifact_content_blobs indexes only blob-backed entries"
    ).toHaveLength(2);

    await scopeA.recover();
    expect(
      await publishedFiles(blobs),
      "per-scope recover never deletes another scope's blobs"
    ).toHaveLength(3);

    await database.transaction(async (tx) => {
      await expect(
        pruneOrphanBlobFiles({ database: tx, files: sharedFiles }),
        "refused inside host transaction"
      ).rejects.toThrow(
        "Cannot prune orphan blob files over a host transaction"
      );
    });

    const result = await pruneOrphanBlobFiles({
      database,
      files: sharedFiles,
    });
    expect(result.pruned, "only the unreferenced orphan is pruned").toBe(1);
    const remaining = await publishedFiles(blobs);
    expect(remaining, "both scopes' blobs kept").toHaveLength(2);
    expect(remaining, "orphan removed").not.toContain(orphanPath);
    expect(
      decoded((await scopeA.readFile(required(a.contentId), "a.txt"))?.blob),
      "scope A blob readable"
    ).toBe("alpha");
    expect(
      decoded((await scopeB.readFile(required(b.contentId), "b.txt"))?.blob),
      "scope B blob readable"
    ).toBe("beta");
  });

  test("pruneOrphanBlobFiles respects orphanGraceMs and serializes retention checks with SQLite write transactions", async () => {
    const database = await files.open();
    await database.run(sql`PRAGMA journal_mode = WAL`);
    const blobs = await scratch();
    const sharedFiles = blobFiles(blobs);

    const freshOrphan = await sharedFiles.publish(
      new TextEncoder().encode("fresh-orphan")
    );
    const staleOrphan = await sharedFiles.publish(
      new TextEncoder().encode("stale-orphan")
    );
    const staleTime = new Date(Date.now() - 120_000);
    await utimes(join(blobs, staleOrphan), staleTime, staleTime);

    const writer = await files
      .client(files.connect(database))
      .transaction("write");
    try {
      await expect(
        pruneOrphanBlobFiles({
          database: files.connect(database),
          files: sharedFiles,
          orphanGraceMs: 60_000,
        }),
        "serializes against an active write transaction"
      ).rejects.toThrow(LOCKED);
    } finally {
      writer.close();
    }
    expect(
      await publishedFiles(blobs),
      "nothing deleted while writer held lock"
    ).toHaveLength(2);

    const result = await pruneOrphanBlobFiles({
      database,
      files: sharedFiles,
      orphanGraceMs: 60_000,
    });
    expect(result.pruned, "only stale orphan pruned").toBe(1);
    const remaining = await publishedFiles(blobs);
    expect(remaining, "fresh orphan protected by grace window").toEqual([
      freshOrphan,
    ]);
  });

  test("normalizes legacy blobId entries in SqliteArtifactStore across all content reads and retains references on write", async () => {
    const database = await memory.open();
    const store = new SqliteArtifactStore({ database, scope: "s" });
    const artifacts = new Artifacts({ store });
    const created = await artifacts.create({
      entries: { "legacy.txt": { bytes: "hello sqlite legacy" } },
      metadata: { messageId: "msg-1", sessionId: "sess-1" },
      name: "Legacy Sqlite",
      type: "text/plain",
    });
    const content = required(created.content);
    await artifacts.tag(content.id, "v1");
    const legacyEntry = content.tree["legacy.txt"];
    if (legacyEntry?.type !== "file" || legacyEntry.blob === undefined) {
      throw new Error("Expected blob-backed entry");
    }
    const legacyBlobId = legacyEntry.blob;

    const legacyTreeJson = JSON.stringify({
      "legacy.txt": {
        blobId: legacyBlobId,
        bytes: legacyEntry.bytes,
        digest: legacyEntry.digest,
        mime: legacyEntry.mime,
        type: "file",
      },
    });
    await database
      .update(artifactContents)
      .set({ tree: sql`${legacyTreeJson}` })
      .where(eq(artifactContents.id, content.id));

    const expectedEntry = {
      blob: legacyBlobId,
      bytes: legacyEntry.bytes,
      digest: legacyEntry.digest,
      mime: legacyEntry.mime,
      type: "file",
    };
    const byId = required(await store.getContent(content.id));
    expect(byId.tree["legacy.txt"], "getContent normalized").toEqual(
      expectedEntry
    );
    expect(
      Object.hasOwn(byId.tree["legacy.txt"] as object, "blobId"),
      "blobId removed"
    ).toBe(false);
    expect(
      (await store.getContentByTag(created.id, "v1"))?.tree["legacy.txt"],
      "getContentByTag normalized"
    ).toEqual(expectedEntry);
    expect(
      (
        await store.getContentByLookup(created.id, {
          messageId: "msg-1",
          sessionId: "sess-1",
        })
      )?.tree["legacy.txt"],
      "getContentByLookup normalized"
    ).toEqual(expectedEntry);
    expect(
      (await store.listContents(created.id))[0]?.tree["legacy.txt"],
      "listContents normalized"
    ).toEqual(expectedEntry);
    expect(
      (await store.listContentsPage({ artifactId: created.id })).items[0]?.tree[
        "legacy.txt"
      ],
      "listContentsPage normalized"
    ).toEqual(expectedEntry);

    expect(
      decoded((await artifacts.readFile(content.id, "legacy.txt"))?.blob),
      "reads legacy blobId entry through Artifacts"
    ).toBe("hello sqlite legacy");

    await artifacts.write({
      artifactId: created.id,
      changes: { put: { "next.txt": { bytes: "next" } } },
    });
    const contentBlobRows = await database
      .select()
      .from(artifactContentBlobs)
      .where(eq(artifactContentBlobs.contentId, content.id));
    expect(
      contentBlobRows.map((row) => row.blobId),
      "artifact_content_blobs retains legacy blob reference"
    ).toContain(legacyBlobId);
    expect(
      await store.findReferences(legacyBlobId),
      "findReferences retains legacy blob"
    ).toEqual({ blobIds: [], contentIds: [content.id] });
    expect(
      decoded((await artifacts.readFile(content.id, "legacy.txt"))?.blob),
      "legacy file remains readable after write"
    ).toBe("hello sqlite legacy");
  });
});
