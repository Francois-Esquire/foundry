import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { durable, step } from "~/authoring";
import { testEngine } from "../helpers/engine";

export async function runDurableProcess(
  state: string,
  log: string,
  entered: string,
  hold: boolean
): Promise<void> {
  const read = step("recover").do(() =>
    durable(async () => {
      appendFileSync(log, "compute\n");
      writeFileSync(entered, "ready");
      if (hold) {
        await new Promise(() => undefined);
      }
      return readFileSync(log, "utf8").trim().split("\n").length;
    })
  );
  const engine = testEngine({ dataDir: state });
  engine.define(read);
  try {
    await engine.start();
    console.log(await engine.execute(read, {}));
  } finally {
    await engine.dispose();
  }
}
