import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { run, step, workflow } from "@foundry.sh/marbles";
import { afterAll, describe, expect, it } from "vitest";
import { dispose, setDefaultRuntime } from "~/authoring/runtime";
import { testEngine } from "./helpers/engine";
import { temporaryDirectory } from "./helpers/temporary";

const NO_NAME = /a key is matched by the definition's name/;
const SRC = resolve("src");

afterAll(async () => {
  await dispose();
});

describe("run.enqueue(name) in a script no workspace hosts", () => {
  it("launches what the script declared on the engine it starts, as the definition's own launch does", async () => {
    const leaf = step("script-leaf").do(() => "leaf");
    const flow = workflow("script-flow").next(leaf);
    const engine = testEngine({
      collect: { flow, leaf },
      pools: { default: { limit: 4 } },
      print: () => undefined,
    });
    setDefaultRuntime(() => Promise.resolve(engine));

    const launched = await run.enqueue<string>("script-leaf");
    await expect(launched.result).resolves.toBe("leaf");
    const flowed = await run.enqueue<string>("script-flow");
    await expect(flowed.result).resolves.toBe("leaf");
    expect(engine.executions.get(flowed.id)).toBeDefined();
    const keyed = await run.enqueue<string>("script-leaf", {}, { key: "k" });
    await expect(keyed.result).resolves.toBe("leaf");
    const same = await run.enqueue(leaf, {}, { key: "k" });
    expect(same.id).toBe(keyed.id);

    const undeclared = step("undeclared-leaf").do(() => "nope");
    await expect(run.enqueue(undeclared, {}, { key: "k" })).rejects.toThrow(
      NO_NAME
    );

    const parent = step("script-parent").do(async () => {
      const child = await run.enqueue<string>("script-leaf");
      const flowRun = await run.enqueue<string>("script-flow");
      return `${await child.result} and ${await flowRun.result}`;
    });
    await expect(run.invoke(parent)).resolves.toBe("leaf and leaf");
  });
});

const BUILD = `import { defineConfig, step, workflow } from "@foundry.sh/marbles";
export default defineConfig({ pools: { children: 1 }, pool: "children" });
export const build = step("build").do((input) => {
  globalThis.bodies = (globalThis.bodies ?? 0) + 1;
  return \`built \${input.ref}\`;
});
export const ship = workflow("ship").next(build.with({ ref: "shipped" }));
`;

const DISPATCH = `import { defineConfig, run, step } from "@foundry.sh/marbles";
export default defineConfig({ pools: { default: 1 } });
export const dispatch = step("dispatch").do(async () => {
  const first = await run.enqueue("build", { ref: "main" }, { key: "k" });
  const again = await run.enqueue("build", { ref: "other" }, { key: "k" });
  const shipped = await run.enqueue("ship");
  const built = await again.result;
  const shippedBuild = await shipped.result;
  return {
    bodies: globalThis.bodies,
    built,
    same: first.id === again.id,
    shipped: shippedBuild,
  };
});
`;

describe("run.enqueue(name) across a workspace's files", {
  timeout: 60_000,
}, () => {
  it("launches a definition another file declares, never importing it, with a key that matches across launches", () => {
    const top = temporaryDirectory("marbles-launch-by-name-");
    const root = join(top, "root");
    const source = join(root, "marbles");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "build.ts"), BUILD);
    writeFileSync(join(source, "dispatch.ts"), DISPATCH);
    const script = join(top, "host.ts");
    writeFileSync(
      script,
      `import { hostWorkspace } from ${JSON.stringify(join(SRC, "workspace/host.ts"))};
const host = await hostWorkspace({
  artifacts: ${JSON.stringify(join(top, "home", "artifacts"))},
  directory: ${JSON.stringify(root)},
  print: () => undefined,
  source: ${JSON.stringify(source)},
  marblesDir: ${JSON.stringify(join(top, "home", "marbles"))},
});
try {
  process.stdout.write(JSON.stringify(await host.engine.run("dispatch", {})));
} finally {
  await host.close();
}
process.exit(0);
`
    );
    const output = execFileSync("bun", ["--no-env-file", script], {
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(JSON.parse(output)).toEqual({
      bodies: 2,
      built: "built main",
      same: true,
      shipped: "built shipped",
    });
  });
});
