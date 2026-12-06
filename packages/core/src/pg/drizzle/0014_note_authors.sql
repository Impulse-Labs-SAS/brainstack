ALTER TABLE "notes" ADD COLUMN "authors" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "trash_notes" ADD COLUMN "authors" text[] DEFAULT '{}'::text[] NOT NULL;