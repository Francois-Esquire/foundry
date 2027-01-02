import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { StoreDatabase } from "~/database/types";
import { editJson, parseJson, scopedFile } from "~/storage/state";

function decode(text: string): unknown {
  const value = parseJson(text);
  if (value === undefined) {
    throw new Error(
      "Cannot export invalid JSON from the previous Marbles database"
    );
  }
  return value;
}

async function save(path: string, data: unknown) {
  await editJson(path, z.unknown(), (current) => {
    if (current === undefined) {
      return data;
    }
    if (isDeepStrictEqual(current, data)) {
      return current;
    }
    throw new Error(
      `Cannot replace existing Marbles state at ${path} during upgrade`
    );
  });
}

export async function exportHostFiles(tx: StoreDatabase, directory?: string) {
  const root = () => {
    if (!directory) {
      throw new Error(
        "Upgrading this database requires a state directory to save existing Marbles settings and history"
      );
    }
    return directory;
  };
  const workspaces = await tx.all<{ hosted: number; triggers: number }>(
    sql`select id,root,config,coalesce(cwd,root) as cwd,first_seen as firstSeen,last_seen as lastSeen,hosted,triggers from marbles_workspaces order by id`
  );
  if (workspaces.length) {
    await save(
      join(root(), "workspaces.json"),
      workspaces.map((row) => ({
        ...row,
        hosted: Boolean(row.hosted),
        triggers: Boolean(row.triggers),
      }))
    );
  }
  const [identity] = await tx.all<{ key: string }>(
    sql`select key from marbles_identity_keys`
  );
  if (identity) {
    await save(join(root(), "identity.json"), identity.key);
  }
  const providers = await tx.all<{
    scope: string;
    configuration: string;
    revision: number;
  }>(
    sql`select scope,configuration,revision from marbles_provider_configurations`
  );
  if (providers.length) {
    await save(join(root(), "provider-settings.json"), {
      revision: providers.reduce(
        (revision, row) => Math.max(revision, row.revision),
        0
      ),
      scopes: Object.fromEntries(
        providers.map(({ scope, configuration }) => [
          scope,
          decode(configuration),
        ])
      ),
    });
  }
  const monitors = await tx.all<{
    scope: string;
    key: string;
    observed: string;
    pending: string | null;
    failure: string | null;
  }>(
    sql`select scope,key,observed,pending,failure from marbles_monitor_states`
  );
  for (const [scope, rows] of Map.groupBy(monitors, (row) => row.scope)) {
    await save(
      scopedFile(root(), "monitors", scope),
      Object.fromEntries(
        rows.map(({ key, observed, pending, failure }) => [
          key,
          {
            observed: decode(observed),
            ...(pending === null ? {} : { pending: decode(pending) }),
            ...(failure === null ? {} : { failure: decode(failure) }),
          },
        ])
      )
    );
  }
  const scopes = await tx.all<{ scope: string }>(
    sql`select distinct scope from marbles_usage_facts`
  );
  for (const { scope } of scopes) {
    const rows = await tx.all<{
      id: string;
      runId: string | null;
      fact: string;
      revision: number;
    }>(
      sql`select turn_id as id,run_id as runId,fact,revision from marbles_usage_facts where scope=${scope}`
    );
    await save(scopedFile(root(), "usage", scope), {
      revision: rows.reduce((n, row) => Math.max(n, row.revision), 0),
      turns: Object.fromEntries(
        rows.map(({ id, runId, fact }) => [
          id,
          {
            owner: runId === null ? { kind: "direct" } : { kind: "run", runId },
            value: decode(fact),
          },
        ])
      ),
    });
  }
}
