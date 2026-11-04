import { useSyncExternalStore } from 'react';
import { useQuery, type QueryClient, type QueryFunctionContext } from '@tanstack/react-query';
import { getMe, type User } from '@/api/auth';
import {
  announceSessionChange,
  getSessionState,
  markSessionExpired,
  rememberSessionUser,
  subscribeToSession,
} from '@/api/session';
import { getApiErrorStatus } from '@/utils/errors';
import { appUrl } from '@/utils/navigation';

export const AUTH_QUERY_KEY = ['auth', 'me'] as const;

const AUTH_RETRY_DELAY_MS = 15_000;

/**
 * Leave the page and everything in memory, so one user's data can't reach another.
 * Unsaved edits can make the browser ask first. Staying then leaves the previous user's
 * page under the sign-in dialog, not in use on the new user's session.
 */
export function reloadAsNewUser() {
  markSessionExpired();
  window.location.assign(appUrl('/'));
}

/** null means the server said nobody is signed in. Every other failure throws. */
async function fetchCurrentUser({ client, signal }: QueryFunctionContext): Promise<User | null> {
  try {
    const user = await getMe();
    // Replaced by a newer read, or signed out since: this answer no longer speaks for the tab.
    if (signal.aborted) return user;
    const known = getSessionState().user;
    if (known && known.id !== user.id) {
      // The cookie now belongs to someone else, and this tab holds the previous user's
      // data. The new user is never exposed here: the page is on its way out.
      reloadAsNewUser();
      return await new Promise<never>(() => {});
    }
    // In this order: the route guard reads both, and a page whose session just came back
    // must never look signed out, or it would be sent to the login page and lose its draft.
    client.setQueryData(AUTH_QUERY_KEY, user);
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
