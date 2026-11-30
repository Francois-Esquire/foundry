import { useMission } from "@/hooks/use-mission";
import type { Context } from "@/model/context";
import type { Equip } from "@/model/thread";
import { BriefingView } from "@/views/briefing";
import { HarnessView } from "@/views/harness";

export function AppView({
  context,
  equip,
}: {
  readonly context: Context;
  readonly equip: Equip;
}) {
  const { begin, mission } = useMission(equip);
  return mission ? (
    <HarnessView context={context} picks={mission.picks} run={mission.run} />
  ) : (
    <BriefingView context={context} onStart={begin} />
  );
}
