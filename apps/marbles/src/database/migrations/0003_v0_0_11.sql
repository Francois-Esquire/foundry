DROP TABLE `marbles_identity_keys`;--> statement-breakpoint
DROP TABLE `marbles_monitor_states`;--> statement-breakpoint
DROP TABLE `marbles_provider_configurations`;--> statement-breakpoint
DROP TABLE `marbles_resource_changes`;--> statement-breakpoint
DROP TABLE `marbles_usage_facts`;--> statement-breakpoint
DROP TABLE `marbles_workspaces`;--> statement-breakpoint
ALTER TABLE `marbles_events` ADD `payload_version` integer;--> statement-breakpoint
ALTER TABLE `marbles_observer_scopes` ADD `registration` text;