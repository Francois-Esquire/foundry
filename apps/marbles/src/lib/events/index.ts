import {
  DeliveryEngine,
  type DeliveryStore,
  type EngineOptions,
} from "@foundry/events/host";
import { ScopedStore } from "@foundry/events/store";
import { ambient } from "~/lib/async-context";
import { withinDurableContext } from "~/lib/durable";
import type { WorkspaceRecords } from "~/lib/events/records";
import type { ExecutionContext } from "~/lib/runs/context";
import { inContext } from "~/lib/runs/context";
import { current } from "~/lib/runs/scope";

export {
  DELIVERY_POLL_MS,
  type DeliveryClock,
  type ObserveOptions,
  retryDelay,
} from "@foundry/events/host";
export type DeliveryOptions = Omit<
  EngineOptions,
  "inside" | "invoke" | "incremental" | "store"
> & { readonly context?: ExecutionContext } & (
    | { readonly records: WorkspaceRecords; readonly store?: undefined }
    | { readonly records?: undefined; readonly store: DeliveryStore }
  );
export class Delivery extends DeliveryEngine {
  constructor(options: DeliveryOptions) {
    const built = ambient.snapshot();
    const { context, records } = options;
    super({
      ...options,
      store: new ScopedStore(
        options.store ?? options.records.deliveries,
        options.context?.workspaceId ?? "default"
      ),
      ...(records
        ? {
            lease: {
              claim: (now, ttl) => records.claimDelivery(now, ttl),
              release: () => records.releaseDelivery(),
              renew: async (now, ttl) =>
                records.renewDelivery
                  ? records.renewDelivery(now, ttl)
                  : (await records.deliveries.renewLease(now, ttl)) !== null,
            },
          }
        : {}),
      inside: (work) =>
        built(() =>
          current.exit(() =>
            context === undefined ? work() : inContext(context, work)
          )
        ),
      invoke: (key, work) =>
        withinDurableContext(["observer", key.source, key.name], work),
    });
  }
}
