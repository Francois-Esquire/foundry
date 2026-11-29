import { useCallback, useState } from "react";
import type { Picks } from "@/model/rail";
import type { Equip, Run } from "@/model/thread";

interface Mission {
  readonly picks: Picks;
  readonly run: Run;
}

export function useMission(equip: Equip): {
  readonly begin: (picks: Picks) => void;
  readonly mission: Mission | null;
} {
  const [mission, setMission] = useState<Mission | null>(null);
  const begin = useCallback(
    (picks: Picks) => {
      const { effort, model } = picks;
      setMission({ picks, run: equip({ effort, model }) });
    },
    [equip]
  );
  return { begin, mission };
}
