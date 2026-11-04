import apiClient from '@/api/client';

export interface UserRecord {
  id: string;
  email: string;
  displayName: string;
  role: 'instance_admin' | 'user';
  createdAt: string;
}

export interface CreateUserData {
  email: string;
  displayName: string;
  password: string;
  role?: 'instance_admin' | 'user';
}

export interface UpdateUserData {
  email?: string;
  displayName?: string;
  password?: string;
  role?: 'instance_admin' | 'user';
}

// The admin screens work on the whole list, so this follows the cursor to the end.
export async function getUsers(): Promise<{ items: UserRecord[]; nextCursor: string | null }> {
  const items: UserRecord[] = [];
  let cursor: string | null = null;
  do {
    const response: { data: { items: UserRecord[]; nextCursor: string | null } } = await apiClient.get('/users', {
      params: { limit: 100, ...(cursor ? { cursor } : {}) },
    });
    items.push(...response.data.items);
    cursor = response.data.nextCursor;
  } while (cursor);
  return { items, nextCursor: null };
}

export async function getUser(id: string): Promise<UserRecord> {
  const { data } = await apiClient.get(`/users/${id}`);
  return data;
}

export async function createUser(userData: CreateUserData): Promise<UserRecord> {
  const { data } = await apiClient.post('/users', userData);
  return data;
}

export async function updateUser(id: string, userData: UpdateUserData): Promise<UserRecord> {
  const { data } = await apiClient.patch(`/users/${id}`, userData);
  return data;
}

export async function deleteUser(id: string): Promise<void> {
  await apiClient.delete(`/users/${id}`);
}
