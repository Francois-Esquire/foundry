import type { ScheduleEvent } from "./domain";
export function factOf(event: ScheduleEvent) {
  const base = {
    at: new Date(event.at).toISOString(),
    id: event.id,
  };
  if ("schedule" in event) {
    return { ...base, scheduleId: event.schedule.id, type: event.type };
  }
  if ("occurrence" in event) {
    return {
      ...base,
      occurrenceId: event.occurrence.id,
      scheduleId: event.occurrence.scheduleId,
      type: event.type,
    };
  }
  return { ...base, scheduleId: event.scheduleId, type: event.type };
}
