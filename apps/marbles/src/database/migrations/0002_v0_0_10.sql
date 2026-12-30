CREATE TABLE `queue_run_entries` (
	`body` text NOT NULL,
	`entry_id` text NOT NULL,
	`position` integer NOT NULL,
	`run_id` text NOT NULL,
	`scope` text NOT NULL,
	PRIMARY KEY(`scope`, `run_id`, `entry_id`)
);
--> statement-breakpoint
CREATE INDEX `queue_run_entries_scope_run_position` ON `queue_run_entries` (`scope`,`run_id`,`position`);--> statement-breakpoint
CREATE TABLE `marbles_delivery_leases` (
	`claimed_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`lease_id` text NOT NULL,
	`owner_id` text NOT NULL,
	`scope` text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE `marbles_event_deliveries` (
	`attempts` integer NOT NULL,
	`event_id` text NOT NULL,
	`event_scope` text NOT NULL,
	`failed_at` integer,
	`last_error` text,
	`observer` text NOT NULL,
	`retry_at` integer,
	`scope` text NOT NULL,
	`source` text NOT NULL,
	`status` text NOT NULL,
	PRIMARY KEY(`event_scope`, `event_id`, `scope`, `observer`)
);
--> statement-breakpoint
CREATE INDEX `marbles_event_deliveries_claim` ON `marbles_event_deliveries` (`scope`,`source`,`observer`,`status`,`retry_at`);--> statement-breakpoint
CREATE INDEX `marbles_event_deliveries_scope_status` ON `marbles_event_deliveries` (`scope`,`status`);--> statement-breakpoint
CREATE TABLE `marbles_event_receivers` (
	`event_id` text NOT NULL,
	`event_scope` text NOT NULL,
	`received_at` integer,
	`scope` text NOT NULL,
	`state` text NOT NULL,
	PRIMARY KEY(`event_scope`, `event_id`, `scope`)
);
--> statement-breakpoint
CREATE INDEX `marbles_event_receivers_scope_state` ON `marbles_event_receivers` (`scope`,`state`);--> statement-breakpoint
CREATE INDEX `marbles_event_receivers_state_received_at` ON `marbles_event_receivers` (`state`,`received_at`);--> statement-breakpoint
CREATE TABLE `marbles_events` (
	`data` text NOT NULL,
	`failed_at` integer,
	`id` text NOT NULL,
	`recorded_at` integer NOT NULL,
	`scope` text NOT NULL,
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`source` text NOT NULL,
	`timestamp` text NOT NULL,
	`type` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `marbles_events_scope_id` ON `marbles_events` (`scope`,`id`);--> statement-breakpoint
CREATE INDEX `marbles_events_scope_failed_at` ON `marbles_events` (`scope`,`failed_at`);--> statement-breakpoint
CREATE INDEX `marbles_events_source_failed_recorded` ON `marbles_events` (`source`,`failed_at`,`recorded_at`,`sequence`);
--> statement-breakpoint
DROP TABLE `marbles_automations`;
--> statement-breakpoint
DROP TABLE `marbles_deliveries`;
--> statement-breakpoint
DROP TABLE `marbles_delivery_claims`;
--> statement-breakpoint
DROP TABLE `marbles_execution_gaps`;
--> statement-breakpoint
DROP TABLE `marbles_execution_observations`;
--> statement-breakpoint
DROP TABLE `marbles_executions`;
--> statement-breakpoint
DROP TABLE `marbles_harness_activities`;
--> statement-breakpoint
DROP TABLE `marbles_recoveries`;
--> statement-breakpoint
DROP TABLE `marbles_session_revisions`;
--> statement-breakpoint
DROP TABLE `marbles_workflow_runs`;