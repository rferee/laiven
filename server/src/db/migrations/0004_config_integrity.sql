-- Graphs read attributes and derivatives by identifier, and variables by name. These
-- became unique per project below, and may no longer be empty. Existing data is kept:
-- rows are renamed, never removed, and references follow where they can be determined.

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
-- Attributes with a non-Latin name got an empty identifier. Graphs reading '' keep
-- reading the oldest of them, the same attribute a fresh identifier now names.
WITH targets AS (
	SELECT DISTINCT ON (project_id) project_id, 'attr_' || left(replace(id::text, '-', ''), 8) AS identifier
	FROM "attributes"
	WHERE identifier = '' AND deleted_at IS NULL
	ORDER BY project_id, created_at, id
)
UPDATE "rules" g SET graph = pg_temp.laiven_rewrite_empty_ref(g.graph, 'attribute_input', 'attributeIdentifier', t.identifier)
FROM targets t
WHERE g.project_id = t.project_id
	AND g.graph->'nodes' @> '[{"type":"attribute_input","data":{"attributeIdentifier":""}}]'::jsonb;
--> statement-breakpoint
WITH targets AS (
	SELECT DISTINCT ON (project_id) project_id, 'attr_' || left(replace(id::text, '-', ''), 8) AS identifier
	FROM "attributes"
	WHERE identifier = '' AND deleted_at IS NULL
	ORDER BY project_id, created_at, id
)
UPDATE "builders" g SET graph = pg_temp.laiven_rewrite_empty_ref(g.graph, 'attribute_input', 'attributeIdentifier', t.identifier)
FROM targets t
WHERE g.project_id = t.project_id
	AND g.graph->'nodes' @> '[{"type":"attribute_input","data":{"attributeIdentifier":""}}]'::jsonb;
--> statement-breakpoint
UPDATE "attributes" SET identifier = 'attr_' || left(replace(id::text, '-', ''), 8)
WHERE identifier = '' AND deleted_at IS NULL;
--> statement-breakpoint
-- The same for derivative types, whose identifier could be saved empty.
WITH targets AS (
	SELECT DISTINCT ON (project_id) project_id, 'derivative_' || left(replace(id::text, '-', ''), 8) AS identifier
	FROM "derivative_types"
	WHERE identifier = '' AND deleted_at IS NULL
	ORDER BY project_id, created_at, id
)
UPDATE "rules" g SET graph = pg_temp.laiven_rewrite_empty_ref(g.graph, 'derivative_input', 'derivativeIdentifier', t.identifier)
FROM targets t
WHERE g.project_id = t.project_id
	AND g.graph->'nodes' @> '[{"type":"derivative_input","data":{"derivativeIdentifier":""}}]'::jsonb;
--> statement-breakpoint
WITH targets AS (
	SELECT DISTINCT ON (project_id) project_id, 'derivative_' || left(replace(id::text, '-', ''), 8) AS identifier
	FROM "derivative_types"
	WHERE identifier = '' AND deleted_at IS NULL
	ORDER BY project_id, created_at, id
)
UPDATE "builders" g SET graph = pg_temp.laiven_rewrite_empty_ref(g.graph, 'derivative_input', 'derivativeIdentifier', t.identifier)
FROM targets t
WHERE g.project_id = t.project_id
	AND g.graph->'nodes' @> '[{"type":"derivative_input","data":{"derivativeIdentifier":""}}]'::jsonb;
--> statement-breakpoint
UPDATE "derivative_types" SET identifier = 'derivative_' || left(replace(id::text, '-', ''), 8)
WHERE identifier = '' AND deleted_at IS NULL;
--> statement-breakpoint
-- Duplicates: the oldest keeps its key, graphs keep pointing at it, later rows get a
-- suffix from their own id. Which duplicate a graph read before was arbitrary.
UPDATE "attributes" a SET identifier = left(a.identifier, 240) || '_' || left(replace(a.id::text, '-', ''), 8)
FROM (
	SELECT id, row_number() OVER (PARTITION BY project_id, identifier ORDER BY created_at, id) AS position
	FROM "attributes" WHERE deleted_at IS NULL
) ranked
WHERE a.id = ranked.id AND ranked.position > 1;
--> statement-breakpoint
UPDATE "derivative_types" d SET identifier = left(d.identifier, 240) || '_' || left(replace(d.id::text, '-', ''), 8)
FROM (
	SELECT id, row_number() OVER (PARTITION BY project_id, identifier ORDER BY created_at, id) AS position
	FROM "derivative_types" WHERE deleted_at IS NULL
) ranked
WHERE d.id = ranked.id AND ranked.position > 1;
--> statement-breakpoint
UPDATE "variables" v SET name = left(v.name, 240) || ' (' || left(replace(v.id::text, '-', ''), 8) || ')'
FROM (
	SELECT id, row_number() OVER (PARTITION BY project_id, name ORDER BY created_at, id) AS position
	FROM "variables" WHERE deleted_at IS NULL
) ranked
WHERE v.id = ranked.id AND ranked.position > 1;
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
