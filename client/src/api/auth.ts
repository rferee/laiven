import apiClient from '@/api/client';
import { seg } from '@/api/path';
import { getApiErrorStatus } from '@/utils/errors';

export interface User {
  id: string;
  email: string;
  displayName: string;
  role: 'instance_admin' | 'user';
  createdAt: string;
}

export interface SetupStatus {
  needsSetup: boolean;
}

export interface SetupData {
  email: string;
  displayName: string;
  password: string;
}

export interface ApiKey {
  id: string;
  name: string;
  keyPrefix: string;
  projectId: string | null;
  role: string | null;
  expiresAt?: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface ApiKeyCreateResponse extends ApiKey {
  key: string;
}

export interface CreateApiKeyData {
  name: string;
  projectId?: string;
  role?: string;
  expiresAt?: string;
}

export async function checkSetupStatus(): Promise<SetupStatus> {
  const { data } = await apiClient.get('/auth/setup-status');
  return data;
}

export async function setup(setupData: SetupData): Promise<User> {
  const { data } = await apiClient.post('/auth/setup', setupData);
  return data;
}

export async function login(email: string, password: string): Promise<User> {
  const { data } = await apiClient.post('/auth/login', { email, password });
  return data;
}

export async function logout(): Promise<void> {
  await apiClient.post('/auth/logout');
}

export async function getMe(): Promise<User> {
  const { data } = await apiClient.get('/auth/me');
  // A misconfigured proxy can answer 200 with an HTML page. That isn't a user.
  if (typeof data !== 'object' || data === null || typeof data.id !== 'string') {
    throw new Error('Unexpected response from /auth/me');
  }
  return data;
}

export const SESSION_COOKIE_HELP =
  'This browser did not keep the session cookie, so you are not signed in. Open Laiven over HTTPS. '
  + 'Behind a proxy, the proxy must send X-Forwarded-Proto and the server needs TRUST_PROXY. '
  + 'On a trusted HTTP-only network, set COOKIE_SECURE=false on the server.';

/**
 * Call after a sign-in succeeds, before recording it. A secure cookie over plain HTTP
 * never reaches the browser, and the sign-in response looks the same. Any answer but
 * 401 says nothing about the cookie, so only a 401 is false.
 */
export async function isSessionCookieKept(): Promise<boolean> {
  try {
    await getMe();
    return true;
  } catch (err) {
    return getApiErrorStatus(err) !== 401;
  }
}

export async function getApiKeys(): Promise<ApiKey[]> {
  const { data } = await apiClient.get('/auth/api-keys');
  return data;
}

export async function createApiKey(keyData: CreateApiKeyData): Promise<ApiKeyCreateResponse> {
  const { data } = await apiClient.post('/auth/api-keys', keyData);
  return data;
}

export async function deleteApiKey(id: string): Promise<void> {
  await apiClient.delete(`/auth/api-keys/${seg(id)}`);
}

export async function updateProfile(data: {
  displayName?: string;
  currentPassword?: string;
  newPassword?: string;
}): Promise<User> {
  const { data: result } = await apiClient.patch('/auth/profile', data);
  return result;
}
