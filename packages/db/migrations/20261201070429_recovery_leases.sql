CREATE TABLE "recovery_leases" (
	"name" text PRIMARY KEY NOT NULL,
	"token" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "recovery_leases_token_unique" UNIQUE("token"),
	CONSTRAINT "recovery_leases_name_check" CHECK (length("recovery_leases"."name") BETWEEN 3 AND 64 AND "recovery_leases"."name" ~ '^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)+$')
);
