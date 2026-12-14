CREATE TABLE `agent_messages` (
	`created_at` integer NOT NULL,
	`id` text NOT NULL,
	`metadata` text,
	`parts` text NOT NULL,
	`position` integer NOT NULL,
	`role` text NOT NULL,
	`scope` text NOT NULL,
	`session_id` text NOT NULL,
	`status` text NOT NULL,
	`summarized` integer,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE INDEX `agent_messages_scope_session_position` ON `agent_messages` (`scope`,`session_id`,`position`);--> statement-breakpoint
CREATE INDEX `agent_messages_scope_session_summarized_position` ON `agent_messages` (`scope`,`session_id`,`summarized`,`position`);--> statement-breakpoint
CREATE TABLE `agent_sessions` (
	`created_at` integer NOT NULL,
	`id` text NOT NULL,
	`parent_message_id` text,
	`parent_session_id` text,
	`recursion_depth` integer,
	`revision` integer,
	`scope` text NOT NULL,
	`status` text NOT NULL,
	`title` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE TABLE `artifact_blob_chunks` (
	`blob_id` text NOT NULL,
	`chunk_id` text NOT NULL,
	`scope` text NOT NULL,
	PRIMARY KEY(`scope`, `chunk_id`, `blob_id`)
);
--> statement-breakpoint
CREATE INDEX `artifact_blob_chunks_scope_blob` ON `artifact_blob_chunks` (`scope`,`blob_id`);--> statement-breakpoint
CREATE TABLE `artifact_blobs` (
	`byte_length` integer NOT NULL,
	`bytes` blob,
	`chunks` text,
	`created_at` integer NOT NULL,
	`digest` text NOT NULL,
	`id` text NOT NULL,
	`path` text,
	`scope` text NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE INDEX `artifact_blobs_scope_digest` ON `artifact_blobs` (`scope`,`digest`);--> statement-breakpoint
CREATE UNIQUE INDEX `artifact_blobs_scope_path` ON `artifact_blobs` (`scope`,`path`);--> statement-breakpoint
CREATE TABLE `artifact_content_blobs` (
	`blob_id` text NOT NULL,
	`content_id` text NOT NULL,
	`scope` text NOT NULL,
	PRIMARY KEY(`scope`, `blob_id`, `content_id`)
);
--> statement-breakpoint
CREATE INDEX `artifact_content_blobs_scope_content` ON `artifact_content_blobs` (`scope`,`content_id`);--> statement-breakpoint
CREATE TABLE `artifact_contents` (
	`artifact_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`digest` text NOT NULL,
	`frozen_at` integer,
	`id` text NOT NULL,
	`metadata` text NOT NULL,
	`revision` integer NOT NULL,
	`scope` text NOT NULL,
	`state` text NOT NULL,
	`tag` text,
	`tree` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE INDEX `artifact_contents_scope_artifact` ON `artifact_contents` (`scope`,`artifact_id`,`id`);--> statement-breakpoint
CREATE INDEX `artifact_contents_scope_artifact_tag` ON `artifact_contents` (`scope`,`artifact_id`,`tag`);--> statement-breakpoint
CREATE TABLE `artifacts` (
	`archived_at` integer,
	`content_id` text,
	`created_at` integer NOT NULL,
	`id` text NOT NULL,
	`id_lower` text NOT NULL,
	`id_order` blob NOT NULL,
	`metadata` text NOT NULL,
	`name` text NOT NULL,
	`name_lower` text NOT NULL,
	`published_at` integer,
	`scope` text NOT NULL,
	`status` text NOT NULL,
	`text_units` text NOT NULL,
	`type` text NOT NULL,
	`type_lower` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE INDEX `artifacts_scope_created` ON `artifacts` (`scope`,`created_at`,`id_order`);--> statement-breakpoint
CREATE INDEX `artifacts_scope_type_created` ON `artifacts` (`scope`,`type`,`created_at`,`id_order`);--> statement-breakpoint
CREATE TABLE `authorization_claims` (
	`claimed_at` integer NOT NULL,
	`grant_id` text NOT NULL,
	`invocation_id` text NOT NULL,
	`request_fingerprint` text,
	`scope` text NOT NULL,
	PRIMARY KEY(`scope`, `invocation_id`)
);
--> statement-breakpoint
CREATE INDEX `authorization_claims_scope_grant` ON `authorization_claims` (`scope`,`grant_id`);--> statement-breakpoint
CREATE TABLE `authorization_grants` (
	`action` text NOT NULL,
	`created_at` integer NOT NULL,
	`id` text NOT NULL,
	`invocation_id` text,
	`issuance_key` text,
	`position` integer NOT NULL,
	`record` text NOT NULL,
	`revision` integer NOT NULL,
	`scope` text NOT NULL,
	`session_id` text,
	`state` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE INDEX `authorization_grants_scope_position` ON `authorization_grants` (`scope`,`position`);--> statement-breakpoint
CREATE INDEX `authorization_grants_scope_state` ON `authorization_grants` (`scope`,`state`);--> statement-breakpoint
CREATE INDEX `authorization_grants_scope_state_action` ON `authorization_grants` (`scope`,`state`,`action`);--> statement-breakpoint
CREATE INDEX `authorization_grants_scope_session` ON `authorization_grants` (`scope`,`session_id`);--> statement-breakpoint
CREATE INDEX `authorization_grants_scope_issuance` ON `authorization_grants` (`scope`,`issuance_key`);--> statement-breakpoint
CREATE INDEX `authorization_grants_scope_invocation` ON `authorization_grants` (`scope`,`invocation_id`);--> statement-breakpoint
CREATE TABLE `authorization_restrictions` (
	`action` text NOT NULL,
	`applies_under` text,
	`created_at` integer NOT NULL,
	`id` text NOT NULL,
	`kind` text NOT NULL,
	`position` integer NOT NULL,
	`record` text NOT NULL,
	`revision` integer NOT NULL,
	`scope` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE INDEX `authorization_restrictions_scope_position` ON `authorization_restrictions` (`scope`,`position`);--> statement-breakpoint
CREATE INDEX `authorization_restrictions_scope_action` ON `authorization_restrictions` (`scope`,`action`);--> statement-breakpoint
CREATE TABLE `queue_jobs` (
	`body` text NOT NULL,
	`id` text NOT NULL,
	`idempotency_key` text,
	`scope` text NOT NULL,
	`state` text NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE INDEX `queue_jobs_scope_state` ON `queue_jobs` (`scope`,`state`);--> statement-breakpoint
CREATE UNIQUE INDEX `queue_jobs_scope_idempotency_key` ON `queue_jobs` (`scope`,`idempotency_key`);--> statement-breakpoint
CREATE TABLE `queue_pools` (
	`limit` integer,
	`name` text NOT NULL,
	`scope` text NOT NULL,
	`state` text NOT NULL,
	PRIMARY KEY(`scope`, `name`)
);
--> statement-breakpoint
CREATE TABLE `queue_runs` (
	`available_at` integer,
	`body` text NOT NULL,
	`id` text NOT NULL,
	`job_id` text NOT NULL,
	`lease_expires_at` integer,
	`pool` text,
	`scope` text NOT NULL,
	`state` text NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE INDEX `queue_runs_scope_state` ON `queue_runs` (`scope`,`state`);--> statement-breakpoint
CREATE INDEX `queue_runs_scope_job` ON `queue_runs` (`scope`,`job_id`);--> statement-breakpoint
CREATE INDEX `queue_runs_scope_state_available` ON `queue_runs` (`scope`,`state`,`available_at`);--> statement-breakpoint
CREATE INDEX `queue_runs_scope_state_lease_expires` ON `queue_runs` (`scope`,`state`,`lease_expires_at`);--> statement-breakpoint
CREATE INDEX `queue_runs_scope_pool_state` ON `queue_runs` (`scope`,`pool`,`state`);--> statement-breakpoint
CREATE TABLE `queue_suspensions` (
	`body` text NOT NULL,
	`id` text NOT NULL,
	`run_id` text NOT NULL,
	`scope` text NOT NULL,
	`state` text NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE INDEX `queue_suspensions_scope_run` ON `queue_suspensions` (`scope`,`run_id`);--> statement-breakpoint
CREATE TABLE `queue_watermarks` (
	`scope` text PRIMARY KEY NOT NULL,
	`value` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `sandbox_containers` (
	`created_at` integer NOT NULL,
	`id` text NOT NULL,
	`native_id` text,
	`position` integer NOT NULL,
	`scope` text NOT NULL,
	`spec` text NOT NULL,
	`status` text NOT NULL,
	`updated_at` integer NOT NULL,
	`holder` text,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE INDEX `sandbox_containers_scope_position` ON `sandbox_containers` (`scope`,`position`);--> statement-breakpoint
CREATE TABLE `scheduling_cursors` (
	`body` text NOT NULL,
	`next_due_at` integer,
	`schedule_id` text NOT NULL,
	`scope` text NOT NULL,
	PRIMARY KEY(`scope`, `schedule_id`)
);
--> statement-breakpoint
CREATE INDEX `scheduling_cursors_scope_next_due` ON `scheduling_cursors` (`scope`,`next_due_at`);--> statement-breakpoint
CREATE TABLE `scheduling_occurrences` (
	`body` text NOT NULL,
	`id` text NOT NULL,
	`scheduled_for` integer NOT NULL,
	`schedule_id` text NOT NULL,
	`scope` text NOT NULL,
	`state` text NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE INDEX `scheduling_occurrences_scope_schedule_state` ON `scheduling_occurrences` (`scope`,`schedule_id`,`state`);--> statement-breakpoint
CREATE TABLE `scheduling_schedules` (
	`body` text NOT NULL,
	`id` text NOT NULL,
	`scope` text NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE TABLE `task_dependencies` (
	`depends_on_id` text NOT NULL,
	`position` integer NOT NULL,
	`scope` text NOT NULL,
	`task_id` text NOT NULL,
	PRIMARY KEY(`scope`, `task_id`, `depends_on_id`)
);
--> statement-breakpoint
CREATE INDEX `task_dependencies_scope_position` ON `task_dependencies` (`scope`,`position`);--> statement-breakpoint
CREATE INDEX `task_dependencies_scope_depends_on` ON `task_dependencies` (`scope`,`depends_on_id`);--> statement-breakpoint
CREATE INDEX `task_dependencies_task` ON `task_dependencies` (`task_id`);--> statement-breakpoint
CREATE INDEX `task_dependencies_depends_on` ON `task_dependencies` (`depends_on_id`);--> statement-breakpoint
CREATE TABLE `tasks` (
	`created_at` integer NOT NULL,
	`description` text,
	`id` text PRIMARY KEY NOT NULL,
	`metadata` text NOT NULL,
	`parent_id` text,
	`path` text NOT NULL,
	`position` integer NOT NULL,
	`revision` integer NOT NULL,
	`scope` text NOT NULL,
	`settled_at` integer,
	`status` text NOT NULL,
	`tags` text NOT NULL,
	`title` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tasks_scope_position` ON `tasks` (`scope`,`position`);--> statement-breakpoint
CREATE INDEX `tasks_scope_parent` ON `tasks` (`scope`,`parent_id`);--> statement-breakpoint
CREATE INDEX `tasks_scope_path` ON `tasks` (`scope`,`path`);--> statement-breakpoint
CREATE INDEX `tasks_scope_status` ON `tasks` (`scope`,`status`);--> statement-breakpoint
CREATE INDEX `tasks_parent` ON `tasks` (`parent_id`);--> statement-breakpoint
CREATE TABLE `workspace_entries` (
	`bytes` integer,
	`created_at` integer NOT NULL,
	`digest` text,
	`extension` text,
	`id` text NOT NULL,
	`kind` text,
	`mime` text,
	`name` text NOT NULL,
	`path` text NOT NULL,
	`scope` text NOT NULL,
	`target` text,
	`type` text NOT NULL,
	`updated_at` integer NOT NULL,
	`workspace_id` text NOT NULL,
	PRIMARY KEY(`scope`, `workspace_id`, `id`)
);
--> statement-breakpoint
CREATE INDEX `workspace_entries_scope_workspace_path` ON `workspace_entries` (`scope`,`workspace_id`,`path`,`id`);--> statement-breakpoint
CREATE INDEX `workspace_entries_scope_workspace_type_path` ON `workspace_entries` (`scope`,`workspace_id`,`type`,`path`,`id`);--> statement-breakpoint
CREATE TABLE `workspaces` (
	`created_at` integer NOT NULL,
	`id` text NOT NULL,
	`last_reconciled_at` integer NOT NULL,
	`name` text NOT NULL,
	`revision` integer NOT NULL,
	`scope` text NOT NULL,
	`source_id` text,
	`source_kind` text NOT NULL,
	`source_path` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE INDEX `workspaces_scope_created` ON `workspaces` (`scope`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `workspaces_scope_source_path` ON `workspaces` (`scope`,`source_path`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `workspaces_scope_source_id` ON `workspaces` (`scope`,`source_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `marbles_automations` (
	`agent_id` text NOT NULL,
	`at` text NOT NULL,
	`created_at` text NOT NULL,
	`enabled` integer NOT NULL,
	`id` text NOT NULL,
	`input` text,
	`key` text NOT NULL,
	`owner_definition` text NOT NULL,
	`owner_path` text NOT NULL,
	`owner_run_id` text NOT NULL,
	`scope` text NOT NULL,
	`session_id` text NOT NULL,
	`source` text,
	`version` integer NOT NULL,
	`workflow` text NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE TABLE `marbles_deliveries` (
	`failed_at` integer,
	`id` text NOT NULL,
	`record` text NOT NULL,
	`recorded_at` integer NOT NULL,
	`scope` text NOT NULL,
	`source` text NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE INDEX `marbles_deliveries_scope_failed_at` ON `marbles_deliveries` (`scope`,`failed_at`);--> statement-breakpoint
CREATE INDEX `marbles_deliveries_source_failed_recorded` ON `marbles_deliveries` (`source`,`failed_at`,`recorded_at`);--> statement-breakpoint
CREATE TABLE `marbles_delivery_claims` (
	`owner_id` text,
	`owner_pid` integer,
	`owner_started` text,
	`scope` text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE `marbles_execution_gaps` (
	`gap_scope` text NOT NULL,
	`removed` integer NOT NULL,
	`scope` text NOT NULL,
	`through` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`scope`, `gap_scope`)
);
--> statement-breakpoint
CREATE TABLE `marbles_execution_observations` (
	`observation` text NOT NULL,
	`observation_id` text NOT NULL,
	`position` integer NOT NULL,
	`run_id` text NOT NULL,
	`scope` text NOT NULL,
	PRIMARY KEY(`scope`, `run_id`, `observation_id`)
);
--> statement-breakpoint
CREATE INDEX `marbles_execution_observations_scope_run_position` ON `marbles_execution_observations` (`scope`,`run_id`,`position`);--> statement-breakpoint
CREATE TABLE `marbles_executions` (
	`id` text NOT NULL,
	`progress` text,
	`revision` integer DEFAULT 0 NOT NULL,
	`scope` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE TABLE `marbles_harness_activities` (
	`key` text NOT NULL,
	`record` text NOT NULL,
	`revision` integer NOT NULL,
	`run_id` text NOT NULL,
	`scope` text NOT NULL,
	`status` text NOT NULL,
	PRIMARY KEY(`scope`, `key`)
);
--> statement-breakpoint
CREATE INDEX `marbles_harness_activities_scope_run` ON `marbles_harness_activities` (`scope`,`run_id`);--> statement-breakpoint
CREATE INDEX `marbles_harness_activities_scope_status` ON `marbles_harness_activities` (`scope`,`status`);--> statement-breakpoint
CREATE TABLE `marbles_identity_keys` (
	`id` integer PRIMARY KEY NOT NULL,
	`key` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `marbles_monitor_states` (
	`failure` text,
	`key` text NOT NULL,
	`observed` text NOT NULL,
	`pending` text,
	`scope` text NOT NULL,
	PRIMARY KEY(`scope`, `key`)
);
--> statement-breakpoint
CREATE TABLE `marbles_observer_scopes` (
	`scope` text PRIMARY KEY NOT NULL,
	`synced_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `marbles_observers` (
	`name` text NOT NULL,
	`scope` text NOT NULL,
	`source` text NOT NULL,
	`types` text,
	PRIMARY KEY(`scope`, `source`, `name`)
);
--> statement-breakpoint
CREATE TABLE `marbles_provider_configurations` (
	`configuration` text NOT NULL,
	`revision` integer NOT NULL,
	`scope` text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE INDEX `marbles_provider_configurations_revision` ON `marbles_provider_configurations` (`revision`);--> statement-breakpoint
CREATE TABLE `marbles_recoveries` (
	`at` text NOT NULL,
	`scope` text PRIMARY KEY NOT NULL,
	`steps` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `marbles_resource_changes` (
	`id` text NOT NULL,
	`kind` text NOT NULL,
	`removed` integer DEFAULT false NOT NULL,
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workspace_id` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `marbles_resource_changes_kind_id` ON `marbles_resource_changes` (`kind`,`id`);--> statement-breakpoint
CREATE INDEX `marbles_resource_changes_workspace_sequence` ON `marbles_resource_changes` (`workspace_id`,`sequence`);--> statement-breakpoint
CREATE TABLE `marbles_session_revisions` (
	`revision` integer NOT NULL,
	`scope` text NOT NULL,
	`session_id` text NOT NULL,
	PRIMARY KEY(`scope`, `session_id`)
);
--> statement-breakpoint
CREATE TABLE `marbles_usage_facts` (
	`fact` text NOT NULL,
	`revision` integer NOT NULL,
	`run_id` text,
	`scope` text NOT NULL,
	`turn_id` text NOT NULL,
	PRIMARY KEY(`scope`, `turn_id`)
);
--> statement-breakpoint
CREATE INDEX `marbles_usage_facts_scope_revision` ON `marbles_usage_facts` (`scope`,`revision`);--> statement-breakpoint
CREATE TABLE `marbles_workflow_runs` (
	`ledger` text NOT NULL,
	`literals` text NOT NULL,
	`run_id` text NOT NULL,
	`scope` text NOT NULL,
	`session_id` text,
	PRIMARY KEY(`scope`, `run_id`)
);
--> statement-breakpoint
CREATE TABLE `marbles_workspaces` (
	`config` text,
	`cwd` text,
	`first_seen` text NOT NULL,
	`hosted` integer DEFAULT false NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`last_seen` text NOT NULL,
	`root` text NOT NULL
);
