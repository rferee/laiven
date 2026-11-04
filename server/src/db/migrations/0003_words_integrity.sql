CREATE TABLE "project_regeneration" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"requested_generation" integer DEFAULT 0 NOT NULL,
	"completed_generation" integer DEFAULT 0 NOT NULL,
	"run_generation" integer DEFAULT 0 NOT NULL,
	"cursor_word_id" uuid,
	"requested_by" uuid,
	"lease_owner" uuid,
	"lease_expires_at" timestamp with time zone,
	"words_processed" integer DEFAULT 0 NOT NULL,
	"words_changed" integer DEFAULT 0 NOT NULL,
	"issue_count" integer DEFAULT 0 NOT NULL,
	"last_issue" text,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "versions_entity_version_idx";--> statement-breakpoint
ALTER TABLE "word_derivatives" ADD COLUMN "applicable" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "words" ADD COLUMN "revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_regeneration" ADD CONSTRAINT "project_regeneration_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_regeneration" ADD CONSTRAINT "project_regeneration_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Version numbers could collide. Renumber only the histories that hold a duplicate,
-- keeping their order, so the unique index below can be created.
WITH affected AS (
	SELECT DISTINCT entity_type, entity_id FROM (
		SELECT entity_type, entity_id FROM "versions"
		GROUP BY entity_type, entity_id, version_number
		HAVING count(*) > 1
	) duplicated
), numbered AS (
	SELECT v.id, row_number() OVER (
		PARTITION BY v.entity_type, v.entity_id
		ORDER BY v.version_number, v.created_at, v.id
	) AS new_number
	FROM "versions" v
	JOIN affected a ON a.entity_type = v.entity_type AND a.entity_id = v.entity_id
)
UPDATE "versions" v SET version_number = n.new_number
FROM numbered n
WHERE n.id = v.id AND v.version_number <> n.new_number;--> statement-breakpoint
CREATE UNIQUE INDEX "versions_entity_version_unique" ON "versions" USING btree ("entity_type","entity_id","version_number");--> statement-breakpoint
CREATE INDEX "words_project_live_created_idx" ON "words" USING btree ("project_id","created_at","id") WHERE "words"."deleted_at" IS NULL;--> statement-breakpoint
-- Identical relation rows carry no information. Rows that differ in target are kept.
DELETE FROM "word_relations" a USING "word_relations" b
WHERE a.id > b.id
	AND a.word_id = b.word_id
	AND a.attribute_id = b.attribute_id
	AND a.related_word_id = b.related_word_id;--> statement-breakpoint
ALTER TABLE "word_relations" ADD CONSTRAINT "wr_word_attr_target_unique" UNIQUE("word_id","attribute_id","related_word_id");--> statement-breakpoint
-- A one-of option list as new writes store it. Options that become the same text merge
-- into the first, keeping the order.
CREATE FUNCTION pg_temp.laiven_clean_options(options jsonb) RETURNS jsonb
LANGUAGE sql AS $$
	SELECT coalesce(jsonb_agg(to_jsonb(cleaned.option) ORDER BY cleaned.position), '[]'::jsonb)
	FROM (
		SELECT regexp_replace(normalize(item, NFC), '^\s+|\s+$', '', 'g') AS option, min(position) AS position
		FROM jsonb_array_elements_text(options) WITH ORDINALITY AS items(item, position)
		GROUP BY 1
	) cleaned
	WHERE cleaned.option <> ''
$$;
--> statement-breakpoint
-- NFC can make text longer, at most three times over (U+FB2C), and rc2 stored one-of
-- values as written, up to 500 characters. Nothing may be cut to fit.
ALTER TABLE "word_attribute_values" ALTER COLUMN "one_of_value" SET DATA TYPE varchar(1500);--> statement-breakpoint
-- Stored text goes through the same normalization as new writes (NFC, trimmed, and
-- an empty string means no value). That covers one-of options together with the values
-- spelled after them, so searches and uniqueness checks compare like with like. Existing
-- duplicates this reveals are not removed: they are reported the next time one of those
-- words is saved.
DO $$
BEGIN
	IF getdatabaseencoding() = 'UTF8' THEN
		-- Derivatives were generated from the old text, and a derivative can read another
		-- one, so projects where any of this changes regenerate.
		INSERT INTO "project_regeneration" ("project_id", "requested_generation")
		SELECT DISTINCT w.project_id, 1
		FROM "word_attribute_values" v
		JOIN "words" w ON w.id = v.word_id
		WHERE v.string_value <> regexp_replace(normalize(v.string_value, NFC), '^\s+|\s+$', '', 'g')
			OR v.one_of_value <> regexp_replace(normalize(v.one_of_value, NFC), '^\s+|\s+$', '', 'g')
		UNION
		SELECT DISTINCT w.project_id, 1
		FROM "word_derivatives" d
		JOIN "words" w ON w.id = d.word_id
		WHERE d.value <> normalize(d.value, NFC)
			OR d.auto_value <> normalize(d.auto_value, NFC)
		ON CONFLICT ("project_id") DO NOTHING;
		UPDATE "word_attribute_values"
		SET string_value = regexp_replace(normalize(string_value, NFC), '^\s+|\s+$', '', 'g')
		WHERE string_value <> regexp_replace(normalize(string_value, NFC), '^\s+|\s+$', '', 'g');
		UPDATE "word_attribute_values"
		SET one_of_value = regexp_replace(normalize(one_of_value, NFC), '^\s+|\s+$', '', 'g')
		WHERE one_of_value <> regexp_replace(normalize(one_of_value, NFC), '^\s+|\s+$', '', 'g');
		UPDATE "word_derivatives"
		SET value = normalize(value, NFC)
		WHERE value <> normalize(value, NFC);
		UPDATE "word_derivatives"
		SET auto_value = normalize(auto_value, NFC)
		WHERE auto_value <> normalize(auto_value, NFC);
		UPDATE "attributes"
		SET options = pg_temp.laiven_clean_options(options)
		WHERE jsonb_typeof(options) = 'array'
			AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(options) AS items(item) WHERE jsonb_typeof(item) <> 'string')
			AND options <> pg_temp.laiven_clean_options(options);
	END IF;
END $$;--> statement-breakpoint
INSERT INTO "project_regeneration" ("project_id", "requested_generation")
SELECT DISTINCT w.project_id, 1
FROM "word_attribute_values" v
JOIN "words" w ON w.id = v.word_id
WHERE v.string_value = '' OR v.one_of_value = ''
ON CONFLICT ("project_id") DO NOTHING;--> statement-breakpoint
DELETE FROM "word_attribute_values" WHERE string_value = '' OR one_of_value = '';
