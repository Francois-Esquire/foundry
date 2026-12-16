CREATE TABLE `task_metadata` (
	`key` text NOT NULL,
	`scope` text NOT NULL,
	`task_id` text NOT NULL,
	`value` text NOT NULL,
	PRIMARY KEY(`task_id`, `key`)
);
--> statement-breakpoint
CREATE INDEX `task_metadata_scope_key_value` ON `task_metadata` (`scope`,`key`,`value`,`task_id`);--> statement-breakpoint
CREATE INDEX `task_metadata_key_value` ON `task_metadata` (`key`,`value`,`task_id`);--> statement-breakpoint
DROP INDEX `tasks_scope_path`;--> statement-breakpoint
CREATE UNIQUE INDEX `tasks_scope_path` ON `tasks` (`scope`,`path`);--> statement-breakpoint
ALTER TABLE `marbles_workspaces` ADD `triggers` integer DEFAULT true NOT NULL;