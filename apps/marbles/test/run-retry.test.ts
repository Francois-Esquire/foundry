import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { durable, step, workflow } from "~/authoring";
import type { Engine } from "~/lib/engine";
import { testEngine } from "./helpers/engine";
import { type TestHome, testHome } from "./helpers/home";

const SRC = resolve("src");
const HELPERS = resolve("test/helpers");
const PROCESS_TIMEOUT = 60_000;
const TEST_TIMEOUT = 180_000;
const POLL_MS = 25;

const engines: Engine[] = [];

afterEach(async () => {
  for (const engine of engines.splice(0)) {
    await engine.dispose();
  }
});

it("retries a failed run under its own id, from its last finished step, as its workflow or its launch asks", async () => {
  const calls: string[] = [];
  let failures = 0;
  const prepare = step("prepare").do(() => {
    calls.push("prepare");
    return "prepared";
  });
  const publish = step("publish").do(async () => {
    const kept = await durable("draft", () => {
      calls.push("draft");
      return "draft";
    });
    calls.push("publish");
    if (failures > 0) {
      failures -= 1;
      throw new Error("the registry is down");
    }
    return `published ${kept}`;
  });
  const engine = testEngine({ print: () => undefined });
  engines.push(engine);
  engine.define(
    workflow("release")
      .config({ retry: { maxAttempts: 3 } })
      .next(prepare)
      .next(publish)
  );
  engine.define(workflow("plain").next(prepare).next(publish));
  await engine.start();

  failures = 2;
  const retried = await engine.launch<string>("release", {});
  expect(await retried.result, "its workflow asks for three attempts").toBe(
    "published draft"
  );
  expect(calls, "finished work is kept between attempts").toEqual([
    "prepare",
    "draft",
    "publish",
    "publish",
    "publish",
  ]);
  expect(
    (await engine.runs()).map((run) => [run.id, run.status]),
    "one run, whatever its attempts"
  ).toEqual([[retried.id, "complete"]]);

  failures = 1;
  const once = await engine.launch<string>(
    "release",
    {},
    { retry: { maxAttempts: 1 } }
  );
  await expect(once.result, "its launch asks for one attempt").rejects.toThrow(
    "the registry is down"
  );

  failures = 1;
  const asked = await engine.launch<string>(
    "plain",
    {},
    { retry: { backoff: { delay: 1, kind: "fixed" }, maxAttempts: 2 } }
  );
  expect(await asked.result, "its launch asks for two attempts").toBe(
    "published draft"
  );

  failures = 1;
  const unasked = await engine.launch<string>("plain", {});
  await expect(unasked.result, "nobody asks").rejects.toThrow(
    "the registry is down"
  );

  failures = 1;
  const direct = workflow("direct-release")
    .config({ retry: { maxAttempts: 2 } })
    .next(publish);
  expect(
    await engine.execute<string>(direct, {}),
    "a direct workflow keeps its retry configuration"
  ).toBe("published draft");

  failures = 1;
  const fractional = await engine.launch<string>(
    "plain",
    {},
    {
      retry: {
        backoff: { delay: "0.01s", kind: "fixed" },
        maxAttempts: 2,
        maxElapsed: "5.5s",
      },
    }
  );
  expect(
    await fractional.result,
    "fractional retry durations are accepted"
  ).toBe("published draft");

  failures = 1;
  const immediate = await engine.launch<string>(
    "plain",
    {},
    {
      retry: {
        backoff: { delay: 0, kind: "fixed" },
        maxAttempts: 2,
      },
    }
  );
  expect(await immediate.result, "zero retry delay is accepted").toBe(
    "published draft"
  );

  await expect(
    engine.launch<string>(
      "plain",
      {},
      { retry: { backoff: { delay: "nope", kind: "fixed" }, maxAttempts: 2 } }
    ),
    "invalid retry duration is rejected"
  ).rejects.toThrow("Unparseable duration");

  const steady = step("steady")
    .config({ retry: { maxAttempts: 2 } })
    .do(() => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("the registry is down");
      }
      return "steadied";
    });
  const ignoring = testEngine({
    collect: [
      workflow("release")
        .config({ retry: { maxAttempts: 3 } })
        .next(publish),
      workflow("careful").next(steady),
    ],
    ignoreWorkflowRetry: true,
    print: () => undefined,
  });
  engines.push(ignoring);
  await ignoring.start();
  failures = 1;
  await expect(
    ignoring.run<string>("release", {}),
    "an engine told to ignores what the workflow asks"
  ).rejects.toThrow("the registry is down");
  failures = 1;
  await expect(
    ignoring.execute<string>(direct, {}),
    "also for a direct workflow"
  ).rejects.toThrow("the registry is down");
  failures = 1;
  expect(
    await ignoring.run<string>("release", {}, { retry: { maxAttempts: 2 } }),
    "but not what a launch asks"
  ).toBe("published draft");
  failures = 1;
  expect(
    await ignoring.run<string>("careful", {}),
    "nor what a step asks"
  ).toBe("steadied");
});

function host(home: TestHome, marks: string, body: string): string {
  const script = join(home.path, `${String(Date.now())}-host.ts`);
  writeFileSync(
    script,
    `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { Catalog } from ${JSON.stringify(join(SRC, "authoring/catalog.ts"))};
import { durable, run, step, workflow } from ${JSON.stringify(join(SRC, "authoring/index.ts"))};
import { Marbles, sqliteStore } from ${JSON.stringify(join(SRC, "entries/sdk.ts"))};
import { testEngine } from ${JSON.stringify(join(HELPERS, "engine.ts"))};
const mark = (what) => appendFileSync(${JSON.stringify(marks)}, what + "\\n");
const isRunning = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const prepare = step("prepare").do(() => {
  mark("prepare");
  return "prepared";
});
const publish = step("publish").do(async () => {
  const draft = await durable("draft", () => {
    mark("draft");
    return "draft";
  });
  const answer = await run.ask.question({ title: "Publish?" });
  if (existsSync(${JSON.stringify(`${marks}.child`)})) {
    const child = Number(readFileSync(${JSON.stringify(`${marks}.child`)}, "utf8"));
    mark(isRunning(child) ? "child running" : "child stopped");
  }
  mark("publish");
  if (process.env.MARBLES_TEST_HANG) {
    await run.exec(["sh", "-c", "echo $$ > " + ${JSON.stringify(`${marks}.child`)} + "; exec sleep 120"]);
  }
  return "published " + draft + " " + String(answer);
});
const release = workflow("release").config({ retry: { maxAttempts: 3 } }).next(prepare).next(publish);
const embedded = () => new Marbles({
  askable: true,
  definitions: [release],
  execution: "external",
  root: ${JSON.stringify(home.path)},
  store: sqliteStore(${JSON.stringify(join(home.path, "sdk", "marbles.db"))}),
}).start();
const engine = process.env.MARBLES_TEST_SDK ? (await embedded()).engine : await testEngine({
  askable: true,
  catalog: Catalog.collect([release]),
  print: () => undefined,
  ...(process.env.MARBLES_TEST_SWEEP ? { recoveryIntervalMs: Number(process.env.MARBLES_TEST_SWEEP) } : {}),
  dataDir: ${JSON.stringify(join(home.path, "state"))},
  spawned: ${JSON.stringify(home.layout.spawned)},
}).start();
const launched = await engine.launch("release", {}, { idempotencyKey: "release-1", retry: { maxAttempts: 3 } });
launched.result.catch(() => undefined);
${body}
`
  );
  return script;
}

async function waitFor<T>(find: () => T | undefined): Promise<T> {
  const deadline = Date.now() + PROCESS_TIMEOUT;
  for (;;) {
    const found = find();
    if (found !== undefined) {
      return found;
    }
    if (Date.now() > deadline) {
      throw new Error("timed out");
    }
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
}

function exited(child: ChildProcess): Promise<unknown> {
  return child.exitCode === null && child.signalCode === null
    ? new Promise((done) => child.once("exit", done))
    : Promise.resolve();
}

const marked = (marks: string): string[] =>
  existsSync(marks)
    ? readFileSync(marks, "utf8").split("\n").filter(Boolean)
    : [];

const ANSWER_AND_HANG = `for (;;) {
  const open = (await engine.feed()).find((entry) => entry.input?.status === "open");
  if (open) {
    await engine.answer(open.id, "yes");
    break;
  }
  await new Promise((done) => setTimeout(done, 20));
}
process.stdout.write(JSON.stringify({ id: launched.id }) + "\\n");
await new Promise(() => undefined);`;

const FINISH = `process.stdout.write(JSON.stringify({ standing: true }) + "\\n");
const result = await launched.result;
const runs = (await engine.runs()).map((run) => [run.id, run.status]);
await engine.dispose();
process.stdout.write(JSON.stringify({ id: launched.id, result, reused: launched.reused, runs }) + "\\n");
process.exit(0);`;

interface Hosted {
  readonly child: ChildProcess;
  line<T>(index: number): Promise<T>;
}

function hosted(
  home: TestHome,
  script: string,
  env: Record<string, string> = {}
): Hosted {
  const child = spawn("bun", [script], {
    cwd: resolve("."),
    env: { ...home.env, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  home.track(child.pid, false);
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  return {
    child,
    line: <T>(index: number) =>
      waitFor(() => {
        const lines = output.split("\n");
        return lines.length > index + 1
          ? (JSON.parse(lines[index] ?? "{}") as T)
          : undefined;
      }),
  };
}

async function killedWhilePublishing(
  home: TestHome,
  marks: string,
  before: () => Promise<void> = () => Promise.resolve(),
  env: Record<string, string> = {}
): Promise<string> {
  const first = hosted(home, host(home, marks, ANSWER_AND_HANG), {
    ...env,
    MARBLES_TEST_HANG: "1",
  });
  const { id } = await first.line<{ id: string }>(0);
  await waitFor(() => (marked(`${marks}.child`).length > 0 ? true : undefined));
  await before();
  first.child.kill("SIGKILL");
  await exited(first.child);
  return id;
}

const FINISHED = ["prepare", "draft", "publish", "child stopped", "publish"];

it(
  "carries a run on in the next process when the one running it is killed, keeping its id, its finished steps, its durable work and its answers",
  async () => {
    const home = testHome();
    const marks = join(home.path, "marks");
    const id = await killedWhilePublishing(home, marks);
    const next = hosted(home, host(home, marks, FINISH));
    expect(
      await next.line(1),
      "the next process finishes the same run"
    ).toEqual({
      id,
      result: "published draft yes",
      reused: true,
      runs: [[id, "complete"]],
    });
    expect(
      marked(marks),
      "only the interrupted step runs again, once the command it left is stopped"
    ).toEqual(FINISHED);
  },
  TEST_TIMEOUT
);

it.each([
  ["an engine", { MARBLES_TEST_SWEEP: "50" }],
  ["an external SDK instance", { MARBLES_TEST_SDK: "1" }],
])(
  "carries a run on in %s that was already standing by, once its sweep finds the owner gone",
  async (_, env) => {
    const home = testHome();
    const marks = join(home.path, "marks");
    let standby: Hosted | undefined;
    const standBy = async () => {
      standby = hosted(home, host(home, marks, FINISH), env);
      await standby.line(0);
    };
    const id = await killedWhilePublishing(home, marks, standBy, env);
    expect(
      await standby?.line(1),
      "the standing engine finishes the same run"
    ).toMatchObject({ id, result: "published draft yes" });
    expect(
      marked(marks),
      "only the interrupted step runs again, once the command it left is stopped"
    ).toEqual(FINISHED);
  },
  TEST_TIMEOUT
);
