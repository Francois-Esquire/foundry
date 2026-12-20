import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { step, workflow } from "~/authoring/builder";
import { agent } from "~/authoring/resources";
import { run as ambientRun } from "~/authoring/run";
import type { Engine } from "~/lib/engine";
import type { StepSnapshot } from "~/model/dashboard";
import { dashboardSnapshot } from "~/workspace/snapshot";
import { startEngine } from "./helpers/engine";

const engines: Engine[] = [];

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
});

function flatten(steps: readonly StepSnapshot[]): StepSnapshot[] {
  return steps.flatMap((item) => [item, ...flatten(item.children)]);
}

it("a step named `a.b` keeps its own turns: its sibling `a`, and `a`'s dynamic child, never take them", async () => {
  const reviewer = agent({ name: "reviewer", prompt: "Review." });
  const shared = step("shared").do(async () => {
    const session = await reviewer.session();
    return (await session.generate("shared")).text;
  });
  const own = step("a").do(async () => {
    const session = await reviewer.session();
    await session.generate("a");
    return await ambientRun.invoke(shared);
  });
  const dotted = step("a.b").do(async () => {
    const session = await reviewer.session();
    return (await session.generate("dotted")).text;
  });
  const join = step("join")
    .input(z.object({ a: z.unknown(), "a.b": z.unknown() }))
    .do(() => "joined");
  const flow = workflow("flow").parallel({ a: own, "a.b": dotted }).next(join);
  const engine = await startEngine({
    collect: [reviewer, shared, own, dotted, flow],
    print: () => undefined,
  });
  engines.push(engine);
  const launched = await engine.launch("flow", {});
  await launched.result;
  const snapshot = dashboardSnapshot(await engine.runs(), {
    definitions: engine.definitions(),
    monitors: engine.monitors(),
    root: process.cwd(),
    schedules: [],
    startedAt: 0,
    status: "Ready",
    usage: await engine.readUsage(),
    workspaceId: "test",
  });
  const run = snapshot.runs.find((item) => item.id === launched.id);
  const steps = flatten(run?.steps ?? []);
  const byId = (id: string) => steps.filter((item) => item.id === id);
  const [a] = byId("flow.a");
  const [ab] = byId("flow.a.b");
  expect(a?.usage?.direct.turns).toBe(1);
  expect(a?.usage?.inclusive.turns).toBe(2);
  expect(ab?.name).toBe("a.b");
  expect(ab?.usage?.direct.turns).toBe(1);
  expect(ab?.usage?.inclusive.turns).toBe(1);
  const dynamic = a?.children.find((item) => item.usage);
  expect(dynamic?.usage?.direct.turns).toBe(1);
  expect(run?.usage?.turns).toBe(3);
});
