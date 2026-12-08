const [client = "", url = "", sql = "", argsJson = "[]"] =
  process.argv.slice(2);
const { createClient } = await import(client);
const probe = createClient({ url });
try {
  const attempt = await probe.transaction("write");
  await attempt.rollback();
  console.log("free");
} catch (error) {
  console.log(String(error));
} finally {
  probe.close();
}
const db = createClient({ timeout: 10_000, url });
const transaction = await db.transaction("write");
await transaction.execute({
  args: JSON.parse(argsJson),
  sql,
});
await transaction.commit();
db.close();
console.log("written");
