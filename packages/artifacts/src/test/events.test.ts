import { Artifacts } from "@foundry/artifacts";
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite";
import {
  artifactBlobChunks,
  artifactBlobs,
  artifactContentBlobs,
  artifactContents,
  artifacts,
} from "@foundry/artifacts/store/tables";
import { Events, observe } from "@foundry/events";
import { SqliteEventStore } from "@foundry/events/store/sqlite";
import { eventTables } from "@foundry/events/store/tables";
import { libsqlDatabases } from "@foundry/lib/testing";
import { describe, expect, it, vi } from "vitest";

const scope = "default";
const files = libsqlDatabases("file", {
  name: "artifact-events",
  tables: [
    ...eventTables,
    artifacts,
    artifactContents,
    artifactContentBlobs,
    artifactBlobs,
    artifactBlobChunks,
  ],
});
describe.each(["memory", "sqlite"] as const)(
  "%s artifact events",
  (backend) => {
    it("publishes an artifact ID once and keeps content out of the event", async () => {
      const database = backend === "sqlite" ? await files.open() : undefined;
      const library = database
        ? new Artifacts({
            store: new SqliteArtifactStore({
              database,
              events: new Events({
                store: new SqliteEventStore({ database, scope }),
              }),
              scope,
            }),
          })
        : new Artifacts();
      const received: unknown[] = [];
      const handle = await observe(
        library,
        (event) => {
          received.push(event.data);
        },
        { name: "index", types: ["artifact.created"] }
      );
      try {
        const created = await library.create({
          entries: { "note.md": { bytes: "private body" } },
          name: "Notes",
          type: "text/markdown",
        });
        await vi.waitFor(() =>
          expect(received).toEqual([{ artifactId: created.id }])
        );
      } finally {
        await handle.remove();
      }
    });
  }
);
