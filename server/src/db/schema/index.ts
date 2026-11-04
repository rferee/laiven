import {
  pgTable,
  pgEnum,
  uuid,
  varchar,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  index,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const userRoleEnum = pgEnum('user_role', ['instance_admin', 'user']);

export const projectRoleEnum = pgEnum('project_role', ['project_admin', 'editor', 'viewer']);

export const attributeTypeEnum = pgEnum('attribute_type', [
  'string',
  'one_of',
  'integer',
  'boolean',
  'single_relation',
  'multiple_relation',
]);

export const uniqueModeEnum = pgEnum('unique_mode', [
  'off',
  'case_sensitive',
  'case_insensitive',
]);

export const variableDataTypeEnum = pgEnum('variable_data_type', ['string', 'one_of', 'integer', 'boolean']);
export const variableKindEnum = pgEnum('variable_kind', ['constant', 'array']);

export const entityTypeEnum = pgEnum('entity_type', [
  'word',
  'attribute',
  'variable',
  'rule',
  'builder',
  'derivative_type',
]);

export const changeTypeEnum = pgEnum('change_type', ['created', 'updated', 'deleted', 'cascade']);

export interface NodeGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface GraphNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: Record<string, unknown>;
}

export interface GraphEdge {
  id: string;
  source: string;
  sourceHandle: string;
  target: string;
  targetHandle: string;
}

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  // Stored normalized (trimmed, lowercase). Unique among active users only, so a
  // deactivated user's address can be used again.
  email: varchar('email', { length: 600 }).notNull(),
  displayName: varchar('display_name', { length: 255 }).notNull(),
  passwordHash: varchar('password_hash', { length: 255 }).notNull(),
  role: userRoleEnum('role').notNull().default('user'),
  // Bumped on password change. Sessions store the value they were issued with
  // and stop working once it no longer matches.
  sessionEpoch: integer('session_epoch').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('users_active_email_unique').on(sql`lower(${table.email})`).where(sql`${table.deletedAt} IS NULL`),
]);

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 255 }).notNull(),
  description: text('description'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const projectMembers = pgTable('project_members', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  role: projectRoleEnum('role').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('pm_user_id_idx').on(table.userId),
  unique('pm_unique').on(table.projectId, table.userId),
]);

export const apiKeys = pgTable('api_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 255 }).notNull(),
  keyHash: varchar('key_hash', { length: 255 }).notNull().unique(),
  keyPrefix: varchar('key_prefix', { length: 10 }).notNull(),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  role: projectRoleEnum('role'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
}, (table) => [
  // Finds keys still hashed with bcrypt, the only keys looked up by prefix.
  index('ak_prefix_idx').on(table.keyPrefix),
]);

export const attributes = pgTable('attributes', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 255 }).notNull(),
  identifier: varchar('identifier', { length: 300 }).notNull(),
  type: attributeTypeEnum('type').notNull(),
  required: boolean('required').notNull().default(false),
  uniqueMode: uniqueModeEnum('unique_mode').notNull().default('off'),
  displayOrder: integer('display_order').notNull().default(0),
  description: text('description'),
  options: jsonb('options').$type<string[]>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('attributes_project_deleted_idx').on(table.projectId, table.deletedAt),
  // Word values and graphs are keyed by identifier.
  uniqueIndex('attributes_project_identifier_unique').on(table.projectId, table.identifier).where(sql`${table.deletedAt} IS NULL`),
]);

export const variables = pgTable('variables', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 300 }).notNull(),
  kind: variableKindEnum('kind').notNull().default('array'),
  dataType: variableDataTypeEnum('data_type').notNull().default('string'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('variables_project_deleted_idx').on(table.projectId, table.deletedAt),
  // Graphs refer to variables by name.
  uniqueIndex('variables_project_name_unique').on(table.projectId, table.name).where(sql`${table.deletedAt} IS NULL`),
]);

export const variableItems = pgTable('variable_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  variableId: uuid('variable_id').notNull().references(() => variables.id, { onDelete: 'cascade' }),
  value: varchar('value', { length: 1000 }).notNull(),
  displayOrder: integer('display_order').notNull().default(0),
}, (table) => [
  index('variable_items_variable_id_idx').on(table.variableId),
]);

export const rules = pgTable('rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 255 }).notNull(),
  description: text('description'),
  enabled: boolean('enabled').notNull().default(true),
  graph: jsonb('graph').notNull().$type<NodeGraph>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('rules_project_deleted_idx').on(table.projectId, table.deletedAt),
]);

// Which rules run during word validation, in what order, required vs warning.
export const wordRuleLinks = pgTable('word_rule_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  ruleId: uuid('rule_id').notNull().references(() => rules.id, { onDelete: 'cascade' }),
  required: boolean('required').notNull().default(true),
  displayOrder: integer('display_order').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('wrl_project_id_idx').on(table.projectId),
  index('wrl_rule_id_idx').on(table.ruleId),
  unique('wrl_unique').on(table.projectId, table.ruleId),
]);

export const builders = pgTable('builders', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 255 }).notNull(),
  graph: jsonb('graph').notNull().$type<NodeGraph>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('builders_project_deleted_idx').on(table.projectId, table.deletedAt),
]);

export const derivativeTypes = pgTable('derivative_types', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 255 }).notNull(),
  identifier: varchar('identifier', { length: 300 }).notNull(),
  required: boolean('required').notNull().default(false),
  builderId: uuid('builder_id').references(() => builders.id),
  displayOrder: integer('display_order').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('derivative_types_project_deleted_idx').on(table.projectId, table.deletedAt),
  index('derivative_types_builder_id_idx').on(table.builderId),
  // Graphs and word responses key derivative values by identifier.
  uniqueIndex('derivative_types_project_identifier_unique').on(table.projectId, table.identifier).where(sql`${table.deletedAt} IS NULL`),
]);

export const derivativeTypeDependencies = pgTable('derivative_type_dependencies', {
  id: uuid('id').primaryKey().defaultRandom(),
  derivativeTypeId: uuid('derivative_type_id').notNull().references(() => derivativeTypes.id, { onDelete: 'cascade' }),
  dependsOnId: uuid('depends_on_id').notNull().references(() => derivativeTypes.id, { onDelete: 'cascade' }),
}, (table) => [
  index('dtd_dt_id_idx').on(table.derivativeTypeId),
  index('dtd_depends_on_id_idx').on(table.dependsOnId),
  unique('dtd_unique').on(table.derivativeTypeId, table.dependsOnId),
]);

// Links a library rule to a derivative type as an applicability check,
// ordered and with required/optional semantics per link.
export const derivativeTypeRuleLinks = pgTable('derivative_type_rule_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  derivativeTypeId: uuid('derivative_type_id').notNull().references(() => derivativeTypes.id, { onDelete: 'cascade' }),
  ruleId: uuid('rule_id').notNull().references(() => rules.id, { onDelete: 'cascade' }),
  required: boolean('required').notNull().default(true),
  displayOrder: integer('display_order').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('dtrl_dt_id_idx').on(table.derivativeTypeId),
  index('dtrl_rule_id_idx').on(table.ruleId),
  unique('dtrl_unique').on(table.derivativeTypeId, table.ruleId),
]);

export const words = pgTable('words', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  // Bumped when attribute values are written. A client saving with an older value
  // gets a conflict instead of silently reverting someone else's edit.
  revision: integer('revision').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('words_project_deleted_idx').on(table.projectId, table.deletedAt),
  index('words_project_live_created_idx').on(table.projectId, table.createdAt, table.id).where(sql`${table.deletedAt} IS NULL`),
]);

export const wordAttributeValues = pgTable('word_attribute_values', {
  id: uuid('id').primaryKey().defaultRandom(),
  wordId: uuid('word_id').notNull().references(() => words.id, { onDelete: 'cascade' }),
  attributeId: uuid('attribute_id').notNull().references(() => attributes.id, { onDelete: 'cascade' }),
  stringValue: text('string_value'),
  integerValue: integer('integer_value'),
  booleanValue: boolean('boolean_value'),
  oneOfValue: varchar('one_of_value', { length: 1500 }),
}, (table) => [
  index('wav_word_id_idx').on(table.wordId),
  index('wav_attribute_id_idx').on(table.attributeId),
  unique('wav_word_attr_unique').on(table.wordId, table.attributeId),
]);

export const wordRelations = pgTable('word_relations', {
  id: uuid('id').primaryKey().defaultRandom(),
  wordId: uuid('word_id').notNull().references(() => words.id, { onDelete: 'cascade' }),
  attributeId: uuid('attribute_id').notNull().references(() => attributes.id, { onDelete: 'cascade' }),
  relatedWordId: uuid('related_word_id').notNull().references(() => words.id, { onDelete: 'cascade' }),
}, (table) => [
  index('wr_word_id_idx').on(table.wordId),
  index('wr_related_word_id_idx').on(table.relatedWordId),
  index('wr_attribute_id_idx').on(table.attributeId),
  unique('wr_word_attr_target_unique').on(table.wordId, table.attributeId, table.relatedWordId),
]);

export const wordDerivatives = pgTable('word_derivatives', {
  id: uuid('id').primaryKey().defaultRandom(),
  wordId: uuid('word_id').notNull().references(() => words.id, { onDelete: 'cascade' }),
  derivativeTypeId: uuid('derivative_type_id').notNull().references(() => derivativeTypes.id, { onDelete: 'cascade' }),
  value: text('value'),
  autoValue: text('auto_value'),
  userModified: boolean('user_modified').notNull().default(false),
  // False only for a user-modified value whose word no longer passes the type's
  // applicability rules. The value is kept, and reads hide it, so it comes back if
  // the word becomes eligible again.
  applicable: boolean('applicable').notNull().default(true),
}, (table) => [
  index('wd_word_id_idx').on(table.wordId),
  index('wd_derivative_type_id_idx').on(table.derivativeTypeId),
  unique('wd_word_dt_unique').on(table.wordId, table.derivativeTypeId),
]);

export const versions = pgTable('versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  entityType: entityTypeEnum('entity_type').notNull(),
  entityId: uuid('entity_id').notNull(),
  versionNumber: integer('version_number').notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  snapshot: jsonb('snapshot').notNull(),
  changeType: changeTypeEnum('change_type').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('versions_entity_version_unique').on(table.entityType, table.entityId, table.versionNumber),
]);

// ──────────────────────────────────────────────
// Tables: Derivative regeneration
// ──────────────────────────────────────────────

// One row per project that has ever regenerated. A config change bumps
// requestedGeneration in its own commit; a run works until completedGeneration
// catches up, saving its position with every batch so it can resume after a restart.
export const projectRegeneration = pgTable('project_regeneration', {
  projectId: uuid('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  requestedGeneration: integer('requested_generation').notNull().default(0),
  completedGeneration: integer('completed_generation').notNull().default(0),
  // The generation cursorWordId and the counters below belong to.
  runGeneration: integer('run_generation').notNull().default(0),
  cursorWordId: uuid('cursor_word_id'),
  requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
  // Who may run. A lease rather than a lock on a connection: every batch checks it
  // in its own transaction, and it expires by itself if the process dies.
  leaseOwner: uuid('lease_owner'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  wordsProcessed: integer('words_processed').notNull().default(0),
  wordsChanged: integer('words_changed').notNull().default(0),
  // Derivative types left untouched on some word because a graph could not run.
  issueCount: integer('issue_count').notNull().default(0),
  lastIssue: text('last_issue'),
  lastError: text('last_error'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
