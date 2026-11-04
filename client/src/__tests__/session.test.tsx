import { describe, it, expect, vi, beforeEach, afterAll, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { MantineProvider } from '@mantine/core';
import { Notifications, notifications, notificationsStore } from '@mantine/notifications';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import apiClient from '@/api/client';
import * as authApi from '@/api/auth';
import {
  forgetSessionUser, getSessionState, markSessionExpired, rememberSessionUser,
} from '@/api/session';
import ProtectedRoute from '@/components/ProtectedRoute';
import SessionWatcher from '@/components/SessionWatcher';
import { AUTH_QUERY_KEY, useAuth } from '@/hooks/useAuth';

// The real API client and session state, unlike the suites that mock @/api/client.
vi.mock('@/api/auth', async (original) => ({
  ...(await original<typeof authApi>()),
  getMe: vi.fn(),
  login: vi.fn(),
}));

const alice = { id: 'u1', email: 'alice@example.org', displayName: 'Alice', role: 'user' } as authApi.User;
const httpError = (status: number, body: object = {}) => ({ isAxiosError: true, response: { status, data: body } });

beforeEach(() => {
  forgetSessionUser();
  vi.mocked(authApi.getMe).mockReset();
  vi.mocked(authApi.getMe).mockResolvedValue(alice);
  vi.mocked(authApi.login).mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('API client: what a 401 means', () => {
  const originalAdapter = apiClient.defaults.adapter;

  function respondWith(status: number) {
    apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const response = { data: {}, status, statusText: '', headers: {}, config };
      if (status < 300) return response;
      throw new AxiosError('failed', 'ERR_BAD_RESPONSE', config, null, response);
    };
  }

  afterEach(() => {
    apiClient.defaults.adapter = originalAdapter;
  });

  it('ends the session of a known user', async () => {
    rememberSessionUser(alice);
    respondWith(401);

    const error = await apiClient.get('/projects/p1/words').catch((err) => err);

    expect(error.response.status).toBe(401);
    expect(error.sessionEnded).toBe(true);
    expect(getSessionState()).toEqual({ user: { id: 'u1', email: alice.email }, expired: true });
  });

  it('ends it for /auth/me too, which is how a session found to be gone is noticed', async () => {
    rememberSessionUser(alice);
    respondWith(401);
    await apiClient.get('/auth/me').catch(() => {});
    expect(getSessionState().expired).toBe(true);
  });

  it.each(['/auth/login', '/auth/setup', '/auth/login?next=1'])('does not for %s, where it means wrong credentials', async (url) => {
    rememberSessionUser(alice);
    respondWith(401);

    const error = await apiClient.post(url, {}).catch((err) => err);

    expect(error.response.status).toBe(401);
    expect(error.sessionEnded).toBeUndefined();
    expect(getSessionState().expired).toBe(false);
  });

  it('is just the answer when nobody was signed in', async () => {
    respondWith(401);
    await apiClient.get('/auth/me').catch(() => {});
    expect(getSessionState()).toEqual({ user: null, expired: false });
  });

  it.each([403, 404, 500])('a %i leaves the session alone', async (status) => {
    rememberSessionUser(alice);
    respondWith(status);

    const error = await apiClient.get('/projects/p1/words').catch((err) => err);

    expect(error.response.status).toBe(status);
    expect(error.sessionEnded).toBeUndefined();
    expect(getSessionState().expired).toBe(false);
  });

  it('a request that got no answer leaves the session alone', async () => {
    rememberSessionUser(alice);
    apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      throw new AxiosError('Network Error', 'ERR_NETWORK', config);
    };
    await apiClient.get('/projects/p1/words').catch(() => {});
    expect(getSessionState().expired).toBe(false);
  });

  it('passes a success through', async () => {
    rememberSessionUser(alice);
    respondWith(200);
    expect((await apiClient.get('/projects')).status).toBe(200);
    expect(getSessionState().expired).toBe(false);
  });
});

/** The app always has the auth query mounted, through ProtectedRoute. */
function AuthQuery() {
  useAuth();
  return null;
}

describe('SessionWatcher', () => {
  let queryClient: QueryClient;

  async function renderWatcher() {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.spyOn(queryClient, 'invalidateQueries');
    render(
      <QueryClientProvider client={queryClient}>
        <MantineProvider>
          <Notifications />
          <AuthQuery />
          <SessionWatcher />
        </MantineProvider>
      </QueryClientProvider>,
    );
    // A signed-in answer clears an expired session, so it has to be in before a test expires one.
    await waitFor(() => expect(queryClient.getQueryState(AUTH_QUERY_KEY)?.status).toBe('success'));
  }

  async function expireSession() {
    act(() => markSessionExpired());
    await screen.findByText('Your session has ended');
  }

  // Another tab: the app's own channel doesn't hear what it posts itself.
  const otherTab = new BroadcastChannel('laiven-session');
  afterAll(() => otherTab.close());
  const fromOtherTab = (message: object) => otherTab.postMessage(message);

  function stubLocation() {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign, pathname: '/projects/p1', search: '' });
    return assign;
  }

  it('shows nothing while the session is fine', async () => {
    rememberSessionUser(alice);
    await renderWatcher();
    expect(screen.queryByText('Your session has ended')).toBeNull();
  });

  it('opens a sign-in dialog with the email filled in, and closes when signed back in', async () => {
    const user = userEvent.setup();
    rememberSessionUser(alice);
    vi.mocked(authApi.login).mockResolvedValue(alice);
    await renderWatcher();

    await expireSession();
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe(alice.email);

    await user.type(screen.getByLabelText('Password'), 'secret');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => expect(getSessionState().expired).toBe(false));
    expect(authApi.login).toHaveBeenCalledWith(alice.email, 'secret');
    await waitFor(() => expect(screen.queryByText('Your session has ended')).toBeNull());
    // Whatever failed while signed out loads again.
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith();
  });

  it('stays open and says why when the sign-in fails', async () => {
    const user = userEvent.setup();
    rememberSessionUser(alice);
    vi.mocked(authApi.login).mockRejectedValue(httpError(401, { error: 'Invalid email or password' }));
    await renderWatcher();
    await expireSession();

    await user.type(screen.getByLabelText('Password'), 'wrong');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByText('Invalid email or password')).toBeTruthy();
    expect(getSessionState().expired).toBe(true);
  });

  it("reloads rather than show one user another's data", async () => {
    const user = userEvent.setup();
    const assign = stubLocation();
    rememberSessionUser(alice);
    vi.mocked(authApi.login).mockResolvedValue({ ...alice, id: 'u2', email: 'bob@example.org' });
    await renderWatcher();
    await expireSession();

    await user.clear(screen.getByLabelText('Email'));
    await user.type(screen.getByLabelText('Email'), 'bob@example.org');
    await user.type(screen.getByLabelText('Password'), 'secret');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
    expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
  });

  it('keeps Escape from reaching the page while open', async () => {
    rememberSessionUser(alice);
    await renderWatcher();
    const pageHandler = vi.fn();
    window.addEventListener('keydown', pageHandler);
    try {
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(pageHandler).toHaveBeenCalledTimes(1);

      await expireSession();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(pageHandler).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(window, { key: 'a' });
      expect(pageHandler).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener('keydown', pageHandler);
    }
  });

  it('hides failure toasts behind the dialog, not other ones', async () => {
    rememberSessionUser(alice);
    await renderWatcher();
    await expireSession();

    act(() => {
      notifications.show({ id: 'failed', color: 'red', message: 'Could not save' });
      notifications.show({ id: 'info', color: 'blue', message: 'Saved elsewhere' });
    });

    const ids = () => notificationsStore.getState().notifications.map((toast) => toast.id);
    await waitFor(() => expect(ids()).not.toContain('failed'));
    expect(ids()).toContain('info');
    act(() => notifications.clean());
  });

  it('follows another tab signing out and back in', async () => {
    rememberSessionUser(alice);
    await renderWatcher();

    fromOtherTab({ type: 'logout' });
    expect(await screen.findByText('Your session has ended')).toBeTruthy();

    fromOtherTab({ type: 'login', userId: alice.id });
    await waitFor(() => expect(getSessionState().expired).toBe(false));
    await waitFor(() => expect(queryClient.invalidateQueries).toHaveBeenCalledWith());
  });

  it('reloads when another tab signs in as someone else', async () => {
    const assign = stubLocation();
    rememberSessionUser(alice);
    await renderWatcher();

    fromOtherTab({ type: 'login', userId: 'u2' });

    await waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
  });
});

describe('ProtectedRoute', () => {
  function Where() {
    const location = useLocation();
    return <div data-testid="where">{`${location.pathname}${location.search}`}</div>;
  }

  function renderRoute(props: { requireAdmin?: boolean } = {}, path = '/projects/p1?q=1') {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={queryClient}>
        <MantineProvider>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/projects/p1" element={<ProtectedRoute {...props}><div>Protected</div></ProtectedRoute>} />
              <Route path="*" element={<Where />} />
            </Routes>
          </MemoryRouter>
        </MantineProvider>
      </QueryClientProvider>,
    );
  }

  it('shows a loader and not the page until the user is known', async () => {
    let answer!: (user: authApi.User) => void;
    vi.mocked(authApi.getMe).mockReturnValue(new Promise((resolve) => { answer = resolve; }));

    const { container } = renderRoute();

    expect(container.querySelector('.mantine-Loader-root')).not.toBeNull();
    expect(screen.queryByText('Protected')).toBeNull();

    await act(async () => answer(alice));

    expect(await screen.findByText('Protected')).toBeTruthy();
    expect(container.querySelector('.mantine-Loader-root')).toBeNull();
  });

  it('sends a signed-out visitor to the login page, remembering where they were going', async () => {
    vi.mocked(authApi.getMe).mockRejectedValue(httpError(401));

    renderRoute();

    const where = await screen.findByTestId('where');
    expect(where.textContent).toBe(`/login?returnTo=${encodeURIComponent('/projects/p1?q=1')}`);
    expect(screen.queryByText('Protected')).toBeNull();
  });

  it('sends a non-admin away from an admin page, and lets an admin in', async () => {
    vi.mocked(authApi.getMe).mockResolvedValueOnce(alice);
    const first = renderRoute({ requireAdmin: true });
    expect((await screen.findByTestId('where')).textContent).toBe('/');
    expect(screen.queryByText('Protected')).toBeNull();
    first.unmount();

    vi.mocked(authApi.getMe).mockResolvedValueOnce({ ...alice, role: 'instance_admin' });
    renderRoute({ requireAdmin: true });
    expect(await screen.findByText('Protected')).toBeTruthy();
  });

  it('treats an outage as an outage: no redirect, and a retry that can succeed', async () => {
    const user = userEvent.setup();
    vi.mocked(authApi.getMe).mockRejectedValueOnce(httpError(403, { error: 'Blocked by the proxy' }));

    renderRoute();

    expect(await screen.findByText('Laiven is not available')).toBeTruthy();
    expect(screen.getByText('Blocked by the proxy')).toBeTruthy();
    expect(screen.queryByTestId('where')).toBeNull();

    vi.mocked(authApi.getMe).mockResolvedValueOnce(alice);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Protected')).toBeTruthy();
  });

  it('keeps the page mounted while the session is expired, so unsaved work survives', async () => {
    rememberSessionUser(alice);
    markSessionExpired();
    vi.mocked(authApi.getMe).mockRejectedValue(httpError(401));

    renderRoute();

    expect(await screen.findByText('Protected')).toBeTruthy();
    expect(screen.queryByTestId('where')).toBeNull();
  });
});
