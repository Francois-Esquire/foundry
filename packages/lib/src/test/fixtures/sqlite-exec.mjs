const [path = "", statements = "[]"] = process.argv.slice(2);
const open =
  "Bun" in globalThis
    ? async () => new (await import("bun:sqlite")).Database(path)
    : async () =>
        new (await import("node:sqlite")).DatabaseSync(path, { timeout: 0 });
const database = await open();
try {
  for (const statement of JSON.parse(statements)) {
    database.exec(statement);
  }
  console.log("committed");
} catch (error) {
  console.log(String(error));
} finally {
  database.close();
}
