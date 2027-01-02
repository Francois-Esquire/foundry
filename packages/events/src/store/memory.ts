import { assertEventScope } from "../source";
import { MemoryDeliveryStore } from "./delivery";
import { type EventBatch, ScopedStore } from "./index";

export class MemoryEventStore extends ScopedStore {
  readonly #memory: MemoryDeliveryStore;
  readonly #onWake: ((scope: string) => void) | undefined;
  constructor({
    scope = "default",
    memory = new MemoryDeliveryStore(),
    onWake,
  }: {
    scope?: string;
    memory?: MemoryDeliveryStore;
    onWake?: (scope: string) => void;
  } = {}) {
    assertEventScope(scope);
    super(memory.forScope(scope, onWake), scope);
    this.#onWake = onWake;
    this.#memory = memory;
  }
  stage({ source, events, scope }: EventBatch) {
    this.#memory.assertAvailable(events);
    return {
      commit: () => {
        for (const receiver of this.#memory.record(
          source,
          events,
          [scope],
          Date.now()
        )) {
          this.#onWake?.(receiver);
        }
      },
    };
  }
}
