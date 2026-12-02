import { existsSync } from "node:fs";
import { openDatabase } from "~/database/open";
import { DatabaseOrbits } from "~/database/orbits";
import { stateDatabase } from "~/layout";
import { workspaceOf } from "~/lib/events/orbit";
import { insideState } from "~/state/workspace";

const [state, innerId, innerRoot, factId, go] = process.argv.slice(2);
if (
  state === undefined ||
  innerId === undefined ||
  innerRoot === undefined ||
  factId === undefined ||
  go === undefined
) {
  throw new Error(
    "usage: bun orbit-propagator.ts <state> <innerId> <innerRoot> <factId> <go>"
  );
}

const opened = await openDatabase(stateDatabase(state), {
  busyTimeout: 10_000,
});
if (opened === undefined) {
  throw new Error(`no Marbles database under ${state}`);
}

const orbits = new DatabaseOrbits({
  acceptWorkspace: (id) => insideState(state, id),
  database: opened.database,
});

process.stdout.write("ready\n");
while (!existsSync(go)) {
  await new Promise((settle) => setTimeout(settle, 5));
}

try {
  const from = workspaceOf(innerId, innerRoot);
  const result = await orbits.propagate({
    fact: {
      at: new Date(1000).toISOString(),
      id: factId,
      type: "tasks.changed",
    },
    fromPosition: 1,
    fromWorkspace: from,
    origin: {
      position: 1,
      workspace: from,
    },
    recordedAt: 1000,
    runId: null,
    source: "tasks",
  });
  process.stdout.write(`RESULT:${JSON.stringify(result)}\n`);
} finally {
  opened.close();
}
