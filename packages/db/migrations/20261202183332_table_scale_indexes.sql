-- aptura:no-transaction
-- Indexes for paged lists (docs/tables-at-scale.md). Each is built without blocking writes;
-- every statement is safe to re-run.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "projects_created_idx" ON public."projects" USING btree ("created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "projects_name_trgm_idx" ON public."projects" USING gin ("name" gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "applications_review_order_idx" ON public."applications" USING btree ("status_changed_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "applications_board_idx" ON public."applications" USING btree ("status_changed_at","id") WHERE status IN ('draft', 'submitted', 'in_assessment', 'passed', 'offered', 'onboarding', 'ready', 'staffed', 'declined');
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "applications_expert_created_idx" ON public."applications" USING btree ("expert_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "assessment_attempts_expert_started_idx" ON public."assessment_attempts" USING btree ("expert_id","started_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "project_invitations_project_created_idx" ON public."project_invitations" USING btree ("project_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "prospects_live_first_seen_idx" ON public."prospects" USING btree ("first_seen_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE merged_into IS NULL;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "prospects_display_name_trgm_idx" ON public."prospects" USING gin ("display_name" gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "intake_records_status_received_idx" ON public."intake_records" USING btree ("status","last_received_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "intake_records_recent_idx" ON public."intake_records" USING btree ("last_received_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE status <> 'quarantined';
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "outreach_sequence_enrollments_sequence_enrolled_idx" ON public."outreach_sequence_enrollments" USING btree ("sequence_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
