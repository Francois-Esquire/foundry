import { agentSessions } from "@foundry/agents/store/tables";
import {
  type ArtifactCursor,
  artifactCursor,
  artifactIdSchema,
} from "@foundry/artifacts";
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite";
import { artifacts as artifactRows } from "@foundry/artifacts/store/tables";
import {
  collectPages,
  MAX_PAGE_LIMIT,
  pageFromRows,
} from "@foundry/lib/pagination";
import { storableText } from "@foundry/lib/sqlite";
import { queueRuns } from "@foundry/queue/store/tables";
import { SqliteContainerStore } from "@foundry/sandbox/store/sqlite";
import { sandboxContainers } from "@foundry/sandbox/store/tables";
import { and, eq, ne, sql } from "drizzle-orm";
import { asBusy } from "~/database/busy";
import { inList } from "~/database/lists";
import { DatabaseSessionStore } from "~/database/sessions";
import type { StoreDatabase } from "~/database/types";
import { FEED_ENTRY_TYPE } from "~/lib/feed/entry";

const recordTables = {
  artifact: artifactRows,
  run: queueRuns,
  sandbox: sandboxContainers,
  session: agentSessions,
};

type AttributedKind = keyof typeof recordTables;

function visibleRows(kind: AttributedKind) {
  // Container stores reserve U+001F scopes for their own identities.
  return kind === "sandbox"
    ? sql`instr(${sandboxContainers.scope}, char(31)) = 0`
    : undefined;
}

export async function recordCount(
  database: StoreDatabase,
  kind: "artifact" | "session",
  scope?: string
): Promise<number> {
  const table = recordTables[kind];
  const [row] = await asBusy(() =>
    database
      .select({ count: sql<number>`count(*)` })
      .from(table)
      .where(
        and(
          kind === "artifact"
            ? and(
                ne(artifactRows.status, "archived"),
                ne(artifactRows.type, FEED_ENTRY_TYPE)
              )
            : undefined,
          scope === undefined ? undefined : eq(table.scope, scope)
        )
      )
  );
  return Number(row?.count ?? 0);
}

export async function recordWorkspaces(
  database: StoreDatabase,
  kind: AttributedKind
) {
  const table = recordTables[kind];
  const rows = await asBusy(() =>
    database
      .selectDistinct({ scope: table.scope })
      .from(table)
      .where(visibleRows(kind))
      .orderBy(table.scope)
  );
  return rows.map(({ scope }) => scope);
}

export async function recordAttributions(
  database: StoreDatabase,
  kind: AttributedKind,
  ids: readonly string[]
) {
  const valid = ids.filter(storableText);
  const result = new Map<string, string>();
  if (valid.length > 0) {
    const table = recordTables[kind];
    const rows = await asBusy(() =>
      database
        .select({ id: table.id, scope: table.scope })
        .from(table)
        .where(and(visibleRows(kind), inList(table.id, valid)))
    );
    for (const { id, scope } of rows) {
      if (result.has(id)) {
        throw new Error(`Duplicate ${kind} ID "${id}" in the Marbles database`);
      }
      result.set(id, scope);
    }
  }
  return result;
}

export async function sessionRecords(
  database: StoreDatabase,
  scope: string,
  id?: string
) {
  const store = new DatabaseSessionStore({ database, scope });
  if (id !== undefined) {
    return store.getSessions([id]);
  }
  const rows = await database
    .select({ id: agentSessions.id })
    .from(agentSessions)
    .where(eq(agentSessions.scope, scope))
    .orderBy(agentSessions.id);
  return store.getSessions(rows.map((row) => row.id));
}

export async function artifactRecords(
  database: StoreDatabase,
  scope: string,
  id?: string
) {
  const store = new SqliteArtifactStore({ database, exactTotal: false, scope });
  if (id === undefined) {
    const listed = await collectPages(
      async (after: ArtifactCursor | undefined) => {
        const { artifacts } = await store.listArtifacts({
          ...(after === undefined ? {} : { after }),
          limit: MAX_PAGE_LIMIT + 1,
        });
        return pageFromRows(
          artifacts,
          MAX_PAGE_LIMIT,
          undefined,
          artifactCursor
        );
      }
    );
    return listed.filter((listing) => listing.type !== FEED_ENTRY_TYPE);
  }
  const parsed = artifactIdSchema.safeParse(id);
  const artifact = parsed.success ? await store.getArtifact(parsed.data) : null;
  return artifact ? [artifact] : [];
}

export async function sandboxRecords(
  database: StoreDatabase,
  scope: string,
  id?: string
) {
  const store = new SqliteContainerStore({ database, scope });
  if (id === undefined) {
    return store.list();
  }
  const row = await store.get(id);
  return row ? [row] : [];
}
