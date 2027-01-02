import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const marblesEvents = sqliteTable(
  "marbles_events",
  {
    data: text({ mode: "json" })
      .$type<Readonly<Record<string, unknown>>>()
      .notNull(),
    failedAt: integer("failed_at"),
    id: text().notNull(),
    payloadVersion: integer("payload_version"),
    recordedAt: integer("recorded_at").notNull(),
    scope: text().notNull(),
    sequence: integer().primaryKey({ autoIncrement: true }),
    source: text().notNull(),
    timestamp: text().notNull(),
    type: text().notNull(),
  },
  (table) => [
    uniqueIndex("marbles_events_scope_id").on(table.scope, table.id),
    index("marbles_events_scope_failed_at").on(table.scope, table.failedAt),
    index("marbles_events_source_failed_recorded").on(
      table.source,
      table.failedAt,
      table.recordedAt,
      table.sequence
    ),
  ]
);

export const marblesEventReceivers = sqliteTable(
  "marbles_event_receivers",
  {
    eventId: text("event_id").notNull(),
    eventScope: text("event_scope").notNull(),
    receivedAt: integer("received_at"),
    scope: text().notNull(),
    state: text({ enum: ["unassigned", "assigned", "accepted"] }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.eventScope, table.eventId, table.scope] }),
    index("marbles_event_receivers_scope_state").on(table.scope, table.state),
    index("marbles_event_receivers_state_received_at").on(
      table.state,
      table.receivedAt
    ),
  ]
);

export const marblesEventDeliveries = sqliteTable(
  "marbles_event_deliveries",
  {
    attempts: integer().notNull(),
    eventId: text("event_id").notNull(),
    eventScope: text("event_scope").notNull(),
    failedAt: integer("failed_at"),
    lastError: text("last_error"),
    observer: text().notNull(),
    retryAt: integer("retry_at"),
    scope: text().notNull(),
    source: text().notNull(),
    status: text({
      enum: ["pending", "running", "retry", "succeeded", "failed"],
    }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.eventScope, table.eventId, table.scope, table.observer],
    }),
    index("marbles_event_deliveries_claim").on(
      table.scope,
      table.source,
      table.observer,
      table.status,
      table.retryAt
    ),
    index("marbles_event_deliveries_scope_status").on(
      table.scope,
      table.status
    ),
  ]
);

export const marblesObservers = sqliteTable(
  "marbles_observers",
  {
    name: text().notNull(),
    scope: text().notNull(),
    source: text().notNull(),
    types: text({ mode: "json" }).$type<readonly string[] | null>(),
  },
  (table) => [primaryKey({ columns: [table.scope, table.source, table.name] })]
);

export const marblesObserverScopes = sqliteTable("marbles_observer_scopes", {
  registration: text({ enum: ["catalog", "incremental"] }),
  scope: text().primaryKey(),
  syncedAt: integer("synced_at").notNull(),
});

export const marblesDeliveryLeases = sqliteTable("marbles_delivery_leases", {
  claimedAt: integer("claimed_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  leaseId: text("lease_id").notNull(),
  ownerId: text("owner_id").notNull(),
  scope: text().primaryKey(),
});

export const eventTables = [
  marblesEvents,
  marblesEventReceivers,
  marblesEventDeliveries,
  marblesObservers,
  marblesObserverScopes,
  marblesDeliveryLeases,
] as const;
