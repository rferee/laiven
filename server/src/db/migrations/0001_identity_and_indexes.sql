ALTER TABLE "users" DROP CONSTRAINT "users_email_unique";--> statement-breakpoint
-- The repair below can write more than rc2's 255 characters: how far lowercasing lengthens
-- text depends on the database's locale (Lithuanian ICU triples U+00CC), and a renamed
-- account keeps its whole address behind a prefix. The column has no limit to run into.
-- The application limits what it accepts, to what the unique index on it can hold.
ALTER TABLE "users" ALTER COLUMN "email" SET DATA TYPE text;--> statement-breakpoint
-- Emails become case-insensitive. Active accounts that differ only by case or
-- surrounding whitespace cannot share the new unique index, and merging accounts
-- is not safe to do automatically. The instance admin (then the oldest account)
-- keeps the address; the others stay intact under "duplicate-<id>-<n>-<address>",
-- which an administrator can see in the user list and correct.
DO $$
DECLARE
  account record;
  attempt integer;
  candidate text;
BEGIN
  FOR account IN
    SELECT ranked.id, ranked.address FROM (
      SELECT id, lower(btrim(email)) AS address, row_number() OVER (
        PARTITION BY lower(btrim(email))
        ORDER BY (role = 'instance_admin') DESC, created_at ASC, id ASC
      ) AS position
      FROM users
      WHERE deleted_at IS NULL
    ) AS ranked
    WHERE ranked.position > 1
  LOOP
    attempt := 0;
    LOOP
      candidate := 'duplicate-' || account.id::text || '-' || attempt || '-' || account.address;
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM users WHERE deleted_at IS NULL AND lower(btrim(email)) = candidate
      );
      attempt := attempt + 1;
    END LOOP;
    UPDATE users SET email = candidate, updated_at = now() WHERE id = account.id;
  END LOOP;
END $$;--> statement-breakpoint
UPDATE users SET email = lower(btrim(email)) WHERE email <> lower(btrim(email));--> statement-breakpoint
DROP INDEX "pm_project_user_idx";--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "session_epoch" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "attributes_project_deleted_idx" ON "attributes" USING btree ("project_id","deleted_at");--> statement-breakpoint
CREATE INDEX "builders_project_deleted_idx" ON "builders" USING btree ("project_id","deleted_at");--> statement-breakpoint
CREATE INDEX "dtd_depends_on_id_idx" ON "derivative_type_dependencies" USING btree ("depends_on_id");--> statement-breakpoint
CREATE INDEX "dtrl_rule_id_idx" ON "derivative_type_rule_links" USING btree ("rule_id");--> statement-breakpoint
CREATE INDEX "derivative_types_project_deleted_idx" ON "derivative_types" USING btree ("project_id","deleted_at");--> statement-breakpoint
CREATE INDEX "derivative_types_builder_id_idx" ON "derivative_types" USING btree ("builder_id");--> statement-breakpoint
CREATE INDEX "pm_user_id_idx" ON "project_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "rules_project_deleted_idx" ON "rules" USING btree ("project_id","deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "users_active_email_unique" ON "users" USING btree (lower("email")) WHERE "users"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "variable_items_variable_id_idx" ON "variable_items" USING btree ("variable_id");--> statement-breakpoint
CREATE INDEX "variables_project_deleted_idx" ON "variables" USING btree ("project_id","deleted_at");--> statement-breakpoint
CREATE INDEX "wav_attribute_id_idx" ON "word_attribute_values" USING btree ("attribute_id");--> statement-breakpoint
CREATE INDEX "wd_derivative_type_id_idx" ON "word_derivatives" USING btree ("derivative_type_id");--> statement-breakpoint
CREATE INDEX "wr_related_word_id_idx" ON "word_relations" USING btree ("related_word_id");--> statement-breakpoint
CREATE INDEX "wr_attribute_id_idx" ON "word_relations" USING btree ("attribute_id");--> statement-breakpoint
CREATE INDEX "wrl_rule_id_idx" ON "word_rule_links" USING btree ("rule_id");--> statement-breakpoint
CREATE INDEX "words_project_deleted_idx" ON "words" USING btree ("project_id","deleted_at");--> statement-breakpoint
-- rc2 dropped this index from the schema without a migration, so a database created with
-- `drizzle-kit push` from rc2 lacks it. Migrated databases already have it.
CREATE INDEX IF NOT EXISTS "ak_prefix_idx" ON "api_keys" USING btree ("key_prefix");