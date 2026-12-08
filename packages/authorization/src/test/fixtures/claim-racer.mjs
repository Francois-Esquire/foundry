const [clientPath = "", url = "", grantId = ""] = process.argv.slice(2);
const { createClient } = await import(clientPath);
const db = createClient({ timeout: 10_000, url });
const tx = await db.transaction("write");
console.log("locked");
await new Promise((resolve) => setTimeout(resolve, 150));
const result = await tx.execute({
  args: [grantId],
  sql: "SELECT state, record FROM authorization_grants WHERE scope = 's' AND id = ?",
});
const [row] = result.rows;
const grant = JSON.parse(String(row.record));
if (row.state === "active" && grant.usesRemaining > 0) {
  const remaining = grant.usesRemaining - 1;
  grant.usesRemaining = remaining;
  grant.state = remaining === 0 ? "exhausted" : "active";
  grant.revision += 1;
  await tx.execute({
    args: [grant.state, grant.revision, JSON.stringify(grant), grantId],
    sql: "UPDATE authorization_grants SET state = ?, revision = ?, record = ? WHERE scope = 's' AND id = ?",
  });
  await tx.execute({
    args: [grantId],
    sql: "INSERT INTO authorization_claims (scope, invocation_id, grant_id, claimed_at) VALUES ('s', 'inv-child', ?, 1)",
  });
  await tx.commit();
  console.log("claimed");
} else {
  await tx.commit();
  console.log("exhausted");
}
db.close();
