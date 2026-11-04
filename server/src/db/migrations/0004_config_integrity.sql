-- Graphs read attributes and derivatives by identifier, and variables by name. These
-- became unique per project below, and may no longer be empty. Existing data is kept:
-- rows are renamed, never removed or shortened, and references follow where they can be
-- determined. A rename adds a suffix to as many as 255 characters, so these columns grow
-- first, and the application accepts the same length.
ALTER TABLE "attributes" ALTER COLUMN "identifier" SET DATA TYPE varchar(300);--> statement-breakpoint
ALTER TABLE "derivative_types" ALTER COLUMN "identifier" SET DATA TYPE varchar(300);--> statement-breakpoint
ALTER TABLE "variables" ALTER COLUMN "name" SET DATA TYPE varchar(300);--> statement-breakpoint

-- Rewrites one reference in a graph. Used only for the empty identifiers below.
CREATE FUNCTION pg_temp.laiven_rewrite_empty_ref(graph jsonb, node_type text, data_key text, target text) RETURNS jsonb
LANGUAGE sql AS $$
	SELECT jsonb_set(graph, '{nodes}', jsonb_agg(
		CASE WHEN n->>'type' = node_type AND n->'data'->>data_key = ''
			THEN jsonb_set(n, ARRAY['data', data_key], to_jsonb(target))
			ELSE n
		END ORDER BY position
	))
	FROM jsonb_array_elements(graph->'nodes') WITH ORDINALITY AS nodes(n, position)
$$;
--> statement-breakpoint
-- The key a row is renamed to: its stem and its own id, numbered further if some other
-- live row of the project already holds that. Renames made earlier in this run are
-- visible here, so two rows can't be given the same key.
CREATE FUNCTION pg_temp.laiven_free_key(table_name text, key_column text, project uuid, row_id uuid, stem text, open_text text, close_text text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
	tag text := left(replace(row_id::text, '-', ''), 8);
	attempt integer := 0;
	candidate text;
	taken boolean;
BEGIN
	LOOP
		candidate := stem || open_text || tag || CASE WHEN attempt > 0 THEN '-' || attempt ELSE '' END || close_text;
		EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE project_id = $1 AND deleted_at IS NULL AND %I = $2)', table_name, key_column)
			INTO taken USING project, candidate;
		IF NOT taken THEN
			RETURN candidate;
		END IF;
		attempt := attempt + 1;
	END LOOP;
END
$$;
--> statement-breakpoint
-- Repairs one table's keys among live rows.
-- Duplicates: the oldest keeps its key and graphs keep pointing at it. Later rows are
-- renamed. A graph could have read any of them before and now reads the oldest, so its
-- project regenerates (a pass writes nothing where the result turns out the same).
-- Empty keys, where empty_stem is given: every row is renamed, and graphs reading '' keep
-- reading the oldest, the same row a fresh key now names. With a single such row nothing
-- changes for a graph, so that alone needs no regeneration.
CREATE FUNCTION pg_temp.laiven_repair_keys(table_name text, key_column text, empty_stem text, open_text text, close_text text, node_type text, data_key text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
	entry record;
	replacement text;
	empty_reference jsonb;
BEGIN
	FOR entry IN EXECUTE format($query$
		SELECT id, project_id, key, position FROM (
			SELECT id, project_id, created_at, %1$I AS key,
				row_number() OVER (PARTITION BY project_id, %1$I ORDER BY created_at, id) AS position
			FROM %2$I WHERE deleted_at IS NULL
		) ranked
		WHERE position > 1 OR (key = '' AND %3$L IS NOT NULL)
		ORDER BY project_id, created_at, id
	$query$, key_column, table_name, empty_stem)
	LOOP
		replacement := pg_temp.laiven_free_key(
			table_name, key_column, entry.project_id, entry.id,
			CASE WHEN entry.key = '' AND empty_stem IS NOT NULL THEN empty_stem ELSE entry.key END,
			open_text, close_text
		);
		EXECUTE format('UPDATE %I SET %I = $1 WHERE id = $2', table_name, key_column) USING replacement, entry.id;

		IF entry.key = '' AND entry.position = 1 THEN
			empty_reference := jsonb_build_array(jsonb_build_object('type', node_type, 'data', jsonb_build_object(data_key, '')));
			UPDATE "rules" g SET graph = pg_temp.laiven_rewrite_empty_ref(g.graph, node_type, data_key, replacement)
			WHERE g.project_id = entry.project_id AND g.graph->'nodes' @> empty_reference;
			UPDATE "builders" g SET graph = pg_temp.laiven_rewrite_empty_ref(g.graph, node_type, data_key, replacement)
			WHERE g.project_id = entry.project_id AND g.graph->'nodes' @> empty_reference;
		END IF;

		IF entry.position > 1 THEN
			INSERT INTO "project_regeneration" ("project_id", "requested_generation")
			VALUES (entry.project_id, 1)
			ON CONFLICT ("project_id") DO NOTHING;
		END IF;
	END LOOP;
END
$$;
--> statement-breakpoint
-- Attributes with a non-Latin name got an empty identifier.
SELECT pg_temp.laiven_repair_keys('attributes', 'identifier', 'attr', '_', '', 'attribute_input', 'attributeIdentifier');
--> statement-breakpoint
-- Derivative types could be saved with an empty identifier.
SELECT pg_temp.laiven_repair_keys('derivative_types', 'identifier', 'derivative', '_', '', 'derivative_input', 'derivativeIdentifier');
--> statement-breakpoint
SELECT pg_temp.laiven_repair_keys('variables', 'name', NULL, ' (', ')', NULL, NULL);
--> statement-breakpoint
-- Links to deleted rules did nothing, and links and dependencies across projects could
-- be made by the routes that used to skip the project check. Nothing reads any of them.
DELETE FROM "word_rule_links" l USING "rules" r
WHERE l.rule_id = r.id AND (r.deleted_at IS NOT NULL OR r.project_id <> l.project_id);
--> statement-breakpoint
DELETE FROM "derivative_type_rule_links" l USING "rules" r, "derivative_types" t
WHERE l.rule_id = r.id AND l.derivative_type_id = t.id AND (r.deleted_at IS NOT NULL OR r.project_id <> t.project_id);
--> statement-breakpoint
DELETE FROM "derivative_type_dependencies" d USING "derivative_types" t, "derivative_types" target
WHERE d.derivative_type_id = t.id AND d.depends_on_id = target.id AND target.project_id <> t.project_id;
--> statement-breakpoint
CREATE UNIQUE INDEX "attributes_project_identifier_unique" ON "attributes" USING btree ("project_id","identifier") WHERE "attributes"."deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "derivative_types_project_identifier_unique" ON "derivative_types" USING btree ("project_id","identifier") WHERE "derivative_types"."deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "variables_project_name_unique" ON "variables" USING btree ("project_id","name") WHERE "variables"."deleted_at" IS NULL;
