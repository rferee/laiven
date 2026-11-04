/**
 * What this tab knows about its session, outside React so the API client can report
 * a lost session. A lost session doesn't reload the page: it opens a sign-in dialog
 * over it (components/SessionWatcher.tsx), so unsaved work survives.
 */

export interface SessionUser {
  id: string;
  email: string;
}

export interface SessionState {
  /** The last user this tab was signed in as. Kept while the session is expired. */
  user: SessionUser | null;
  /** That user's session has ended and they haven't signed back in. */
  expired: boolean;
}

export type SessionMessage = { type: 'logout' } | { type: 'login'; userId: string };

let state: SessionState = { user: null, expired: false };
const listeners = new Set<() => void>();

function setState(next: SessionState) {
  if (next.expired === state.expired && next.user?.id === state.user?.id && next.user?.email === state.user?.email) {
    return;
  }
  state = next;
  listeners.forEach((listener) => listener());
}

export function getSessionState(): SessionState {
  return state;
}

export function subscribeToSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function rememberSessionUser(user: SessionUser) {
  setState({ user: { id: user.id, email: user.email }, expired: false });
}

export function forgetSessionUser() {
  setState({ user: null, expired: false });
}

/** Does nothing if nobody was signed in: a 401 is then just the normal answer. */
export function markSessionExpired() {
  if (state.user) setState({ user: state.user, expired: true });
}

/** The same user signed back in somewhere else. */
export function clearSessionExpired() {
  if (state.user) setState({ user: state.user, expired: false });
}

// Other tabs of this browser share the session cookie, so they need to hear about
// sign-ins and sign-outs. Not every environment has BroadcastChannel.
const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('laiven-session');

export function announceSessionChange(message: SessionMessage) {
  channel?.postMessage(message);
}

export function subscribeToSessionChanges(listener: (message: SessionMessage) => void): () => void {
  if (!channel) return () => {};
  const handler = (event: MessageEvent<SessionMessage>) => listener(event.data);
  channel.addEventListener('message', handler);
  return () => channel.removeEventListener('message', handler);
}
