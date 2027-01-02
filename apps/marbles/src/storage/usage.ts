import { z } from "zod";
import { RecordsGate } from "~/lib/events/records-gate";
import type { RecordedUsageFact } from "~/lib/usage";
import { ownerOf, storedUsageFact, type UsageStore } from "~/lib/usage/store";
import { editJson, readStateJson, scopedFile } from "~/storage/state";

export const usageHistory = z
  .object({
    revision: z.int().nonnegative(),
    turns: z.record(
      z.string(),
      z.object({
        owner: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("direct") }),
          z.object({ kind: z.literal("run"), runId: z.string() }),
        ]),
        value: z.unknown(),
      })
    ),
  })
  .default({ revision: 0, turns: {} });

export function usageAt(directory: string, scope: string): UsageStore {
  const path = scopedFile(directory, "usage", scope);
  const gate = new RecordsGate("the usage store is closed");
  let closing: Promise<void> | undefined;
  const write = (fact: RecordedUsageFact, onlyIfMissing: boolean) =>
    gate.run(async () => {
      const value = storedUsageFact(fact);
      await editJson(path, usageHistory, (current) => {
        if (onlyIfMissing && Object.hasOwn(current.turns, value.turnId)) {
          return current;
        }
        return {
          revision: current.revision + 1,
          turns: {
            ...current.turns,
            [value.turnId]: { owner: ownerOf(value), value },
          },
        };
      });
    });
  return {
    close: () => {
      closing ??= gate.close();
      return closing;
    },
    facts: () =>
      gate.run(async () => {
        const { revision, turns } = await readStateJson(path, usageHistory);
        return { facts: Object.values(turns), revision };
      }),
    mark: (fact) => write(fact, true),
    revision: () =>
      gate.run(async () => (await readStateJson(path, usageHistory)).revision),
    save: (fact) => write(fact, false),
  };
}
