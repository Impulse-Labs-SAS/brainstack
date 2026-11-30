CREATE TABLE "delete_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"path" text NOT NULL,
	"notes" integer NOT NULL,
	"requested_by" text,
	"created_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "trash_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"path" text NOT NULL,
	"is_folder" boolean NOT NULL,
	"folders" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"note_count" integer NOT NULL,
	"deleted_by" text,
	"requested_by" text,
	"deleted_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "trash_notes" (
	"entry_id" text NOT NULL,
	"path" text NOT NULL,
	"title" text NOT NULL,
	"markdown" text NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "trash_notes_pkey" PRIMARY KEY("entry_id","path")
);
--> statement-breakpoint
ALTER TABLE "delete_requests" ADD CONSTRAINT "delete_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delete_requests" ADD CONSTRAINT "delete_requests_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trash_entries" ADD CONSTRAINT "trash_entries_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trash_entries" ADD CONSTRAINT "trash_entries_deleted_by_users_id_fk" FOREIGN KEY ("deleted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trash_notes" ADD CONSTRAINT "trash_notes_entry_id_trash_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."trash_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_delete_requests_user" ON "delete_requests" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_trash_entries_owner" ON "trash_entries" USING btree ("owner_id","deleted_at");--> statement-breakpoint
CREATE INDEX "idx_trash_entries_expires" ON "trash_entries" USING btree ("expires_at");