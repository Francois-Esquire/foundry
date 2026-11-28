import type { Loadout } from "../../src/model/context";
import type { Picks } from "../../src/model/rail";
import type { Equip, Run, Thread } from "../../src/model/thread";

export const PICKS: Picks = { avatar: 0, effort: "medium", model: "sonnet" };

export function fakeRun(thread: Thread): {
  readonly equip: Equip;
  readonly goals: string[];
  readonly loadouts: Loadout[];
  readonly run: Run;
} {
  const goals: string[] = [];
  const loadouts: Loadout[] = [];
  const run: Run = (goal, show) => {
    goals.push(goal);
    show(thread);
    return Promise.resolve();
  };
  const equip: Equip = ({ effort, model }) => {
    loadouts.push({ effort, model });
    return run;
  };
  return { equip, goals, loadouts, run };
}
