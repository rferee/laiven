import axios from 'axios';
import { markSessionExpired } from '@/api/session';
import { BASE_PATH } from '@/utils/navigation';

export const SESSION_EXPIRED_EVENT = 'laiven:session-expired';

const apiClient = axios.create({
  baseURL: `${BASE_PATH}/api/v1`,
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
  },
});

// A 401 from these means wrong credentials, not that a session has ended.
const CREDENTIAL_ROUTES = ['/auth/login', '/auth/setup'];

apiClient.interceptors.response.use(
  (response) => response,
  (error) => {
    const path: string = error.config?.url?.split('?')[0] ?? '';
    if (error.response?.status === 401 && !CREDENTIAL_ROUTES.includes(path)) {
      markSessionExpired();
    }
    return Promise.reject(error);
  },
);

export default apiClient;
