ALTER TABLE "user_mentions" ADD COLUMN "read_at" bigint;--> statement-breakpoint
CREATE INDEX "idx_user_mentions_author" ON "user_mentions" USING btree ("author_id","created_at");