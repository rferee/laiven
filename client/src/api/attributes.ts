import apiClient from '@/api/client';
import { seg } from '@/api/path';

export type UniqueMode = 'off' | 'case_sensitive' | 'case_insensitive';

export interface Attribute {
  id: string;
  projectId: string;
  name: string;
  identifier: string;
  type: 'string' | 'one-of' | 'integer' | 'boolean' | 'single-relation' | 'multiple-relation';
  required: boolean;
  displayOrder: number;
  description?: string | null;
  options?: string[] | null;
  uniqueMode: UniqueMode;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAttributeData {
  name: string;
  type: Attribute['type'];
  required?: boolean;
  description?: string;
  options?: string[];
  uniqueMode?: UniqueMode;
}

/** `description: null` clears it. Options go away by themselves when the type isn't one-of. */
export interface UpdateAttributeData {
  name?: string;
  type?: Attribute['type'];
  required?: boolean;
  description?: string | null;
  options?: string[];
  uniqueMode?: UniqueMode;
}

export async function getAttributes(projectId: string) {
  const { data } = await apiClient.get<{ items: Attribute[] }>(
    `/projects/${seg(projectId)}/attributes`,
  );
  return data;
}

export async function createAttribute(projectId: string, payload: CreateAttributeData) {
  const { data } = await apiClient.post<Attribute>(
    `/projects/${seg(projectId)}/attributes`,
    payload,
  );
  return data;
}

export async function updateAttribute(
  projectId: string,
  id: string,
  payload: UpdateAttributeData,
) {
  const { data } = await apiClient.put<Attribute>(
    `/projects/${seg(projectId)}/attributes/${seg(id)}`,
    payload,
  );
  return data;
}

/** Sets the whole order at once. `attributeIds` must list every attribute exactly once. */
export async function reorderAttributes(projectId: string, attributeIds: string[]) {
  const { data } = await apiClient.put<{ success: true }>(
    `/projects/${seg(projectId)}/attributes/order`,
    { attributeIds },
  );
  return data;
}

export async function deleteAttribute(projectId: string, id: string) {
  await apiClient.delete(`/projects/${seg(projectId)}/attributes/${seg(id)}`);
}

