import apiClient from '@/api/client';

export interface DerivativeValue {
  derivativeTypeId: string;
  name?: string;
  identifier?: string;
  /** Not sent by the API: use `name`. Kept until WordEditorPage stops reading it. */
  derivativeTypeName?: string;
  value: string | null;
  autoValue?: string | null;
  userModified?: boolean;
  isUserModified: boolean;
  suggestedValue?: string | null;
}

/** A derivative type the server left untouched on this word because a graph could not run. */
export interface DerivativeIssue {
  derivativeTypeId: string;
  identifier: string;
  stage: 'applicability' | 'builder' | 'dependency';
  error: string;
}

/** A user-modified value kept for a derivative type the word currently doesn't qualify for. */
export interface InapplicableOverride {
  derivativeTypeId: string;
  name: string;
  identifier: string;
  value: string | null;
}

export interface Word {
  id: string;
  projectId: string;
  attributeValues: Record<string, unknown>;
  derivatives: DerivativeValue[];
  /** Send it back as `expectedRevision` when saving, to detect edits made in between. */
  revision: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  relations?: Array<{ attributeId: string; relatedWordId: string }>;
  inapplicableOverrides?: InapplicableOverride[];
  derivativeIssues?: DerivativeIssue[];
}

export interface WordListItem {
  id: string;
  revision: number;
  attributeValues: Record<string, unknown>;
  derivatives: DerivativeValue[];
  createdAt: string;
  updatedAt: string;
}

export interface WordListResponse {
  items: WordListItem[];
  total?: number;
}

export interface WordListParams {
  offset?: number;
  limit?: number;
  sort?: string;
  order?: 'asc' | 'desc';
}

export interface CreateWordData {
  attributeValues: Record<string, unknown>;
}

export interface UpdateWordData {
  attributeValues: Record<string, unknown>;
  expectedRevision?: number;
}

/** An entry of the history list. Snapshots are fetched per version with getWordVersion. */
export interface WordVersionSummary {
  id: string;
  entityId: string;
  versionNumber: number;
  changeType: 'created' | 'updated' | 'deleted' | 'cascade';
  userId: string | null;
  userName: string | null;
  createdAt: string;
}

export interface WordVersion extends WordVersionSummary {
  snapshot: Word;
}

export interface WordRestoreResult {
  success: boolean;
  restoredTo: number;
  /** What the version held that could not be brought back. */
  droppedValues: Array<{ key: string; reason: string }>;
  derivativeIssues: DerivativeIssue[];
  validation: { warnings: unknown[] };
}

export interface RegenerationStatus {
  status: 'completed' | 'running' | 'queued' | 'failed';
  requestedGeneration: number;
  completedGeneration: number;
  wordsProcessed: number;
  wordsChanged: number;
  issueCount: number;
  lastIssue: string | null;
  lastError: string | null;
}

export type SearchLogic = 'AND' | 'OR' | 'NOT';

/** The tree the search endpoint takes: a group, or a condition on one field. */
export type SearchConditionNode =
  | { logic: SearchLogic; children: SearchConditionNode[] }
  | { type: 'attribute' | 'derivative'; field: string; operator: string; value?: unknown };

export interface SearchQuery {
  text?: string;
  /** A tree, or a list of entries combined by `logic`. */
  conditions?: SearchConditionNode | SearchCondition[];
  logic?: SearchLogic;
  sort?: { field: string; order: 'asc' | 'desc' };
  offset?: number;
  limit?: number;
}

/** An entry as the advanced search builder produces it. */
export interface SearchCondition {
  type: 'attribute' | 'derivative' | 'group';
  field?: string;
  operator?: string;
  value?: unknown;
  children?: SearchCondition[];
  logic?: SearchLogic;
}

const NO_VALUE_OPERATORS = new Set(['is_empty', 'is_not_empty']);

function isFilledIn(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

/**
 * Converts builder entries into the tree. An entry still being filled in isn't a
 * filter yet, and sending it would get a 400 while the user is typing the value.
 */
function toConditionNode(entry: SearchCondition): SearchConditionNode | null {
  if (entry.children) {
    const children = entry.children
      .map(toConditionNode)
      .filter((child): child is SearchConditionNode => child !== null);
    return children.length > 0 ? { logic: entry.logic ?? 'AND', children } : null;
  }
  if (entry.type === 'group' || !entry.field || !entry.operator) return null;
  if (!NO_VALUE_OPERATORS.has(entry.operator)) {
    const complete = Array.isArray(entry.value)
      ? entry.value.length > 0 && entry.value.every(isFilledIn)
      : isFilledIn(entry.value);
    if (!complete) return null;
  }
  return { type: entry.type, field: entry.field, operator: entry.operator, value: entry.value };
}

export function toSearchBody({ conditions, logic, ...rest }: SearchQuery) {
  if (!Array.isArray(conditions)) return { ...rest, conditions };
  const root = toConditionNode({ type: 'group', logic: logic ?? 'AND', children: conditions });
  return root ? { ...rest, conditions: root } : rest;
}

export async function getWords(projectId: string, params?: WordListParams) {
  const { data } = await apiClient.get<WordListResponse>(
    `/projects/${projectId}/words`,
    { params },
  );
  return data;
}

export async function createWord(projectId: string, payload: CreateWordData) {
  const { data } = await apiClient.post<Word>(
    `/projects/${projectId}/words`,
    payload,
  );
  return data;
}

export async function getWord(projectId: string, id: string) {
  const { data } = await apiClient.get<Word>(
    `/projects/${projectId}/words/${id}`,
  );
  return data;
}

export async function updateWord(projectId: string, id: string, payload: UpdateWordData) {
  const { data } = await apiClient.put<Word>(
    `/projects/${projectId}/words/${id}`,
    payload,
  );
  return data;
}

export async function deleteWord(projectId: string, id: string) {
  await apiClient.delete(`/projects/${projectId}/words/${id}`);
}

export async function getWordVersions(
  projectId: string,
  id: string,
  params?: { cursor?: string; limit?: number },
) {
  const { data } = await apiClient.get<{ items: WordVersionSummary[]; nextCursor: string | null }>(
    `/projects/${projectId}/words/${id}/versions`,
    { params: { limit: 100, ...params } },
  );
  return data;
}

export async function getWordVersion(
  projectId: string,
  wordId: string,
  versionId: string,
) {
  const { data } = await apiClient.get<WordVersion>(
    `/projects/${projectId}/words/${wordId}/versions/${versionId}`,
  );
  return data;
}

export async function restoreWordVersion(
  projectId: string,
  wordId: string,
  versionId: string,
) {
  const { data } = await apiClient.post<WordRestoreResult>(
    `/projects/${projectId}/words/${wordId}/versions/${versionId}/restore`,
  );
  return data;
}

export async function setDerivativeValue(
  projectId: string,
  wordId: string,
  derivativeTypeId: string,
  value: string,
) {
  const { data } = await apiClient.patch<{
    success: boolean;
    value: string;
    userModified: boolean;
    /** False when the word doesn't qualify for this type: the value is kept but not shown. */
    applicable: boolean;
    derivativeIssues: DerivativeIssue[];
  }>(
    `/projects/${projectId}/words/${wordId}/derivatives/${derivativeTypeId}`,
    { value },
  );
  return data;
}

export async function resetDerivative(
  projectId: string,
  wordId: string,
  derivativeTypeId: string,
) {
  await apiClient.delete(
    `/projects/${projectId}/words/${wordId}/derivatives/${derivativeTypeId}/override`,
  );
}

export async function searchWords(projectId: string, query: SearchQuery) {
  const { data } = await apiClient.post<WordListResponse>(
    `/projects/${projectId}/words/search`,
    toSearchBody(query),
  );
  return data;
}

export async function getRegenerationStatus(projectId: string) {
  const { data } = await apiClient.get<RegenerationStatus>(
    `/projects/${projectId}/words/regeneration-status`,
  );
  return data;
}
