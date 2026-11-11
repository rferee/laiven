import type { QueryClient } from '@tanstack/react-query';
import apiClient from '@/api/client';
import { seg } from '@/api/path';
import type { WordValidationError } from '@/api/words-validate';

export interface DerivativeValue {
  derivativeTypeId: string;
  name?: string;
  identifier?: string;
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
  stage: 'applicability' | 'builder' | 'dependency' | 'required';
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

/** What a create or update returns: the saved word, without what only GET adds. */
export interface SavedWord extends Omit<Word, 'relations' | 'inapplicableOverrides'> {
  derivativeIssues: DerivativeIssue[];
  validation: { warnings: WordValidationError[] };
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

/** A derivative row as a version stored it. It carries no type name. */
export interface WordSnapshotDerivative {
  derivativeTypeId: string;
  value: string | null;
  autoValue?: string | null;
  userModified?: boolean;
  /** False when the word didn't qualify for the type then. Absent in older snapshots. */
  applicable?: boolean;
}

export interface WordSnapshot {
  attributeValues?: Record<string, unknown>;
  /** Absent in older snapshots. */
  attributeValuesById?: Record<string, unknown>;
  derivatives?: WordSnapshotDerivative[];
}

export interface WordVersion extends WordVersionSummary {
  snapshot: WordSnapshot;
}

export interface WordRestoreResult {
  success: boolean;
  restoredTo: number;
  /** What the version held that could not be brought back. */
  droppedValues: Array<{ key: string; reason: string }>;
  derivativeIssues: DerivativeIssue[];
  validation: { warnings: WordValidationError[] };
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
  conditions?: SearchConditionNode;
  sort?: { field: string; order: 'asc' | 'desc' };
  offset?: number;
  limit?: number;
}

/** Word lists hold every word's values: refresh them after any word changes. */
export function invalidateWordLists(queryClient: QueryClient, projectId: string) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ['words-search', projectId] }),
    queryClient.invalidateQueries({ queryKey: ['words-list', projectId] }),
  ]);
}

export async function getWords(projectId: string, params?: WordListParams, signal?: AbortSignal) {
  const { data } = await apiClient.get<WordListResponse>(
    `/projects/${seg(projectId)}/words`,
    { params, signal },
  );
  return data;
}

export async function createWord(projectId: string, payload: CreateWordData) {
  const { data } = await apiClient.post<SavedWord>(
    `/projects/${seg(projectId)}/words`,
    payload,
  );
  return data;
}

export async function getWord(projectId: string, id: string) {
  const { data } = await apiClient.get<Word>(
    `/projects/${seg(projectId)}/words/${seg(id)}`,
  );
  return data;
}

export async function updateWord(projectId: string, id: string, payload: UpdateWordData) {
  const { data } = await apiClient.put<SavedWord>(
    `/projects/${seg(projectId)}/words/${seg(id)}`,
    payload,
  );
  return data;
}

export async function deleteWord(projectId: string, id: string) {
  await apiClient.delete(`/projects/${seg(projectId)}/words/${seg(id)}`);
}

export async function getWordVersions(
  projectId: string,
  id: string,
  params?: { cursor?: string; limit?: number },
) {
  const { data } = await apiClient.get<{ items: WordVersionSummary[]; nextCursor: string | null }>(
    `/projects/${seg(projectId)}/words/${seg(id)}/versions`,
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
    `/projects/${seg(projectId)}/words/${seg(wordId)}/versions/${seg(versionId)}`,
  );
  return data;
}

export async function restoreWordVersion(
  projectId: string,
  wordId: string,
  versionId: string,
) {
  const { data } = await apiClient.post<WordRestoreResult>(
    `/projects/${seg(projectId)}/words/${seg(wordId)}/versions/${seg(versionId)}/restore`,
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
    `/projects/${seg(projectId)}/words/${seg(wordId)}/derivatives/${seg(derivativeTypeId)}`,
    { value },
  );
  return data;
}

export async function resetDerivative(
  projectId: string,
  wordId: string,
  derivativeTypeId: string,
) {
  const { data } = await apiClient.delete<{
    success: boolean;
    value: string | null;
    userModified: boolean;
    derivativeIssues: DerivativeIssue[];
  }>(
    `/projects/${seg(projectId)}/words/${seg(wordId)}/derivatives/${seg(derivativeTypeId)}/override`,
  );
  return data;
}

export async function searchWords(projectId: string, query: SearchQuery, signal?: AbortSignal) {
  const { data } = await apiClient.post<WordListResponse>(
    `/projects/${seg(projectId)}/words/search`,
    query,
    { signal },
  );
  return data;
}

export async function getRegenerationStatus(projectId: string) {
  const { data } = await apiClient.get<RegenerationStatus>(
    `/projects/${seg(projectId)}/words/regeneration-status`,
  );
  return data;
}
