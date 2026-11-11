import apiClient from '@/api/client';
import { seg } from '@/api/path';
import type { RegenerationStatus } from '@/api/words';

/** Items are stored as text, so a read always returns a string. */
export interface VariableItem {
  id: string;
  variableId: string;
  value: string;
  displayOrder: number;
}

/** What a save sends. The server checks the value against the variable's data type. */
export interface VariableItemInput {
  value: string | number | boolean;
}

export interface Variable {
  id: string;
  projectId: string;
  name: string;
  kind: 'constant' | 'array';
  dataType: 'string' | 'one-of' | 'integer' | 'boolean';
  items: VariableItem[];
  createdAt: string;
  updatedAt: string;
  /** Present when the save regenerated derivatives. May still be running. */
  regeneration?: RegenerationStatus;
}

export interface CreateVariableData {
  name: string;
  kind?: 'constant' | 'array';
  dataType?: Variable['dataType'];
  items: VariableItemInput[];
}

export interface UpdateVariableData {
  name?: string;
  kind?: 'constant' | 'array';
  dataType?: Variable['dataType'];
  items?: VariableItemInput[];
}

export async function getVariables(projectId: string) {
  const { data } = await apiClient.get<{ items: Variable[] }>(
    `/projects/${seg(projectId)}/variables`,
  );
  return data;
}

export async function createVariable(projectId: string, payload: CreateVariableData) {
  const { data } = await apiClient.post<Variable>(
    `/projects/${seg(projectId)}/variables`,
    payload,
  );
  return data;
}

export async function updateVariable(
  projectId: string,
  id: string,
  payload: UpdateVariableData,
) {
  const { data } = await apiClient.put<Variable>(
    `/projects/${seg(projectId)}/variables/${seg(id)}`,
    payload,
  );
  return data;
}

export async function deleteVariable(projectId: string, id: string) {
  await apiClient.delete(`/projects/${seg(projectId)}/variables/${seg(id)}`);
}

