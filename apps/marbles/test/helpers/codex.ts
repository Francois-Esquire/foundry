import { writeFileSync } from "node:fs";
import { join, sep } from "node:path";

export function fakeCodex(dir: string): string {
  const path = join(dir, "codex");
  writeFileSync(
    path,
    `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const home = process.env.TEST_CATALOG_DIR || process.env.CODEX_HOME;
let loginKey;
const catalog = home?.startsWith(${JSON.stringify(dir + sep)})
  ? join(home, "models.json")
  : undefined;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    console.log(JSON.stringify({ id, result: { userAgent: "codex/0.156.0" } }));
  } else if (method === "account/login/start") {
    const privateHome = process.env.CODEX_HOME;
    const ephemeral = readFileSync(join(privateHome, "config.toml"), "utf8").includes('"ephemeral"');
    if (!ephemeral || privateHome === home || params.type !== "apiKey") throw new Error("No private API login");
    if (catalog) writeFileSync(join(home, "active-config"), readFileSync(join(privateHome, "config.toml")));
    if ((process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY !== params.apiKey) || (process.env.CODEX_API_KEY && process.env.CODEX_API_KEY !== params.apiKey)) throw new Error("Ambient login variable reached the private account");
    if (existsSync(join(privateHome, "auth.json"))) throw new Error("Copied the saved login");
    loginKey = params.apiKey;
    console.log(JSON.stringify({ id, result: { type: "apiKey" } }));
  } else if (method === "account/read") {
    const account = existsSync(join(home, "subscription")) ? {type:"chatgpt"} : {type:"apiKey"};
    console.log(JSON.stringify({id,result:{account}}));
  } else if (method === "thread/start") {
    if (catalog) writeFileSync(join(home, "turn-login"), loginKey || "subscription");
    console.log(JSON.stringify({id,error:{code:-32603,message:"fixture ended the turn"}}));
  } else if (method === "model/list") {
    if (catalog && loginKey) writeFileSync(join(home, "listing-login"), loginKey);
    const data = catalog && existsSync(catalog)
      ? JSON.parse(readFileSync(catalog, "utf8"))
      : [{ id: "gpt-5.5", isDefault: true }];
    if (data === "hang") {
      writeFileSync(join(home, "listing.pid"), String(process.pid));
      continue;
    }
    console.log(JSON.stringify(data === null
      ? { id, error: { code: -32603, message: "listing failed" } }
      : { id, result: { data, nextCursor: null } }));
  } else {
    console.log(JSON.stringify({ id, error: { code: -32601, message: "unexpected request" } }));
  }
}
`,
    { mode: 0o755 }
  );
  return path;
}
