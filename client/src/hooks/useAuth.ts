import { useSyncExternalStore } from 'react';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { getMe, type User } from '@/api/auth';
import { announceSessionChange, getSessionState, rememberSessionUser, subscribeToSession } from '@/api/session';
import { getApiErrorStatus } from '@/utils/errors';

export const AUTH_QUERY_KEY = ['auth', 'me'] as const;

const AUTH_RETRY_DELAY_MS = 15_000;

/** null means the server said nobody is signed in. Every other failure throws. */
async function fetchCurrentUser(): Promise<User | null> {
  try {
    const user = await getMe();
    rememberSessionUser(user);
    return user;
  } catch (err) {
    if (getApiErrorStatus(err) === 401) return null;
    throw err;
  }
}

function isTransient(err: unknown): boolean {
  const status = getApiErrorStatus(err);
  return status === null || status >= 500;
}

/**
 * Only a 401 means signed out. On any other failure with no user known yet, `isError`
 * is set and the session may well be fine. If a refresh fails that way, the known user
 * stays: an outage isn't a sign-out.
 */
export function useAuth() {
  const { data, isLoading, isError, error, refetch } = useQuery<User | null>({
    queryKey: AUTH_QUERY_KEY,
    queryFn: fetchCurrentUser,
    retry: (failureCount, err) => isTransient(err) && failureCount < 2,
    staleTime: 5 * 60 * 1000,
    // Nothing else would notice the server coming back, as window focus doesn't refetch.
    refetchInterval: (query) => (query.state.status === 'error' && query.state.data === undefined ? AUTH_RETRY_DELAY_MS : false),
  });

  return {
    user: data ?? null,
    isLoading,
    isAuthenticated: !!data,
    isError: isError && data === undefined,
    error,
    refetch,
  };
}

/** Whether the session of the user this tab knows has ended. */
export function useSessionState() {
  return useSyncExternalStore(subscribeToSession, getSessionState);
}

/** Record a sign-in that just succeeded, here and in other tabs. */
export function setSignedInUser(queryClient: QueryClient, user: User) {
  rememberSessionUser(user);
  queryClient.setQueryData(AUTH_QUERY_KEY, user);
  announceSessionChange({ type: 'login', userId: user.id });
}
