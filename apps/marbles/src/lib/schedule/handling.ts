import type { Frame } from "~/lib/runs/scope";

export class HandlerLaunchError extends TypeError {
  constructor(key: string) {
    super(
      `monitor "${key}": a handler cannot return or await a step or workflow; pass it to .do(...) directly, or launch it from the handler with run.enqueue(...) (run.invoke(...) runs it inline)`
    );
  }
}

export const handling = new WeakMap<Frame, string>();

export function refuseStepInMonitorHandler(frame: Frame): void {
  const key = handling.get(frame);
  if (key !== undefined) {
    throw new HandlerLaunchError(key);
  }
}
