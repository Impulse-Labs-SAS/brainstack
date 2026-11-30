ALTER TABLE "user_mentions" ADD COLUMN "notice_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "user_mentions" ADD COLUMN "noticed_at" bigint;--> statement-breakpoint
ALTER TABLE "user_mentions" ADD COLUMN "seen_at" bigint;--> statement-breakpoint
ALTER TABLE "user_mentions" ADD COLUMN "emailed_at" bigint;