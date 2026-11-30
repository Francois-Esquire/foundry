import { createClient } from "@libsql/client";

export async function snapshotSqlite(
  source: string,
  destination: string
): Promise<void> {
  const client = createClient({ url: `file:${source}` });
  let mode: unknown;
  try {
    const journal = await client.execute("PRAGMA journal_mode");
    mode = journal.rows[0]?.[0];
    await client.execute({
      args: [destination],
      sql: "VACUUM INTO ?",
    });
  } finally {
    client.close();
  }
  if (mode === "wal") {
    const copy = createClient({ url: `file:${destination}` });
    try {
      await copy.execute("PRAGMA journal_mode = WAL");
    } finally {
      copy.close();
    }
  }
}

export async function checkSqlite(file: string): Promise<void> {
  const client = createClient({ url: `file:${file}` });
  try {
    const result = await client.execute("PRAGMA integrity_check");
    const values = result.rows.map((row) => row[0]);
    if (values.length !== 1 || values[0] !== "ok") {
      throw new Error(`SQLite integrity check failed: ${values.join("; ")}`);
    }
  } finally {
    client.close();
  }
}
