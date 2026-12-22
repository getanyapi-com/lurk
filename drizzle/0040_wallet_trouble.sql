ALTER TABLE "wallet_connections" ADD COLUMN "trouble" text;--> statement-breakpoint
ALTER TABLE "wallet_connections" ADD COLUMN "trouble_at" timestamp with time zone;