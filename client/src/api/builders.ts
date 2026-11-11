import apiClient from '@/api/client';
import { seg } from '@/api/path';
import type { GraphWarning } from '@/api/rules';
import type { RegenerationStatus } from '@/api/words';
import type { NodeGraph, TraceStep } from '@/node-editor/types';

export type BuilderGraph = NodeGraph;

export interface Builder {
  id: string;
  projectId: string;
  name: string;
  graph: BuilderGraph;
  createdAt: string;
  updatedAt: string;
  /** Present when the save included a graph. */
  graphWarnings?: GraphWarning[];
  /** Present when the save regenerated derivatives. May still be running. */
  regeneration?: RegenerationStatus;
}

export interface CreateBuilderData {
  name: string;
  graph: BuilderGraph;
}

export interface UpdateBuilderData {
  name?: string;
  graph?: BuilderGraph;
  /** The `updatedAt` this edit started from: if the builder has changed since, the save is a 409 GRAPH_CHANGED. */
  expectedUpdatedAt?: string;
}

export interface BuilderTestInput {
  attributeValues: Record<string, unknown>;
  derivativeValues?: Record<string, string | null>;
  /** Runs this graph, such as unsaved editor content, instead of the stored one. */
  graph?: BuilderGraph;
}

export interface BuilderTestResult {
  /** 'error' means the value is unknown, as opposed to ok with no value. */
  status: 'ok' | 'error';
  value: string | null;
  error?: string;
  errorCode?: string;
  trace: TraceStep[];
}

export async function getBuilders(projectId: string) {
  const { data } = await apiClient.get<{ items: Builder[] }>(
    `/projects/${seg(projectId)}/builders`,
  );
  return data;
}

export async function createBuilder(projectId: string, payload: CreateBuilderData) {
  const { data } = await apiClient.post<Builder>(
    `/projects/${seg(projectId)}/builders`,
    payload,
  );
  return data;
}

export async function getBuilder(projectId: string, id: string) {
  const { data } = await apiClient.get<Builder>(
    `/projects/${seg(projectId)}/builders/${seg(id)}`,
  );
  return data;
}

export async function updateBuilder(
  projectId: string,
  id: string,
  payload: UpdateBuilderData,
) {
  const { data } = await apiClient.put<Builder>(
    `/projects/${seg(projectId)}/builders/${seg(id)}`,
    payload,
  );
  return data;
}

export async function deleteBuilder(projectId: string, id: string) {
  await apiClient.delete(`/projects/${seg(projectId)}/builders/${seg(id)}`);
}

export async function testBuilder(
  projectId: string,
  id: string,
  input: BuilderTestInput,
) {
  const { data } = await apiClient.post<BuilderTestResult>(
    `/projects/${seg(projectId)}/builders/${seg(id)}/test`,
    input,
  );
  return data;
}

