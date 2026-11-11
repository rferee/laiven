import { useCallback, useSyncExternalStore } from 'react';
import { notifications } from '@mantine/notifications';
import type { RegenerationStatus } from '@/api/words';

type NotificationPosition = Parameters<typeof notifications.show>[0]['position'];

export function announceRegeneration(status: RegenerationStatus, position: NotificationPosition) {
  if (status.status === 'failed') {
    notifications.show({
      position,
      title: 'Derivatives were not fully updated',
      message: status.lastError ?? 'The update stopped early. Saving again will retry it.',
      color: 'red',
    });
  } else if (status.issueCount > 0) {
    notifications.show({
      position,
      title: `${status.issueCount} derivative problem${status.issueCount === 1 ? '' : 's'}`,
      message: status.lastIssue ?? 'Some derivatives could not be evaluated and were left as they were.',
      color: 'orange',
    });
  } else if (status.wordsChanged > 0) {
    notifications.show({
      position,
      title: 'Derivatives updated',
      message: `${status.wordsChanged} word${status.wordsChanged === 1 ? '' : 's'} changed.`,
      color: 'green',
    });
  }
}

export interface RegenerationWatch {
  /** When it was asked for: a status read before then is about an earlier run. */
  since: number;
  position: NotificationPosition;
}

// The projects whose regeneration is still running, kept outside the page that started
// it so that leaving the page doesn't stop it being followed (RegenerationWatcher).
let watches: ReadonlyMap<string, RegenerationWatch> = new Map();
const listeners = new Set<() => void>();

function setWatches(next: ReadonlyMap<string, RegenerationWatch>) {
  watches = next;
  listeners.forEach((listener) => listener());
}

function subscribeToWatches(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useRegenerationWatches() {
  return useSyncExternalStore(subscribeToWatches, () => watches);
}

export function stopWatchingRegeneration(projectId: string) {
  if (!watches.has(projectId)) return;
  const next = new Map(watches);
  next.delete(projectId);
  setWatches(next);
}

/** For a sign-out: the runs being followed are the signed-out user's. */
export function forgetRegenerationWatches() {
  if (watches.size > 0) setWatches(new Map());
}

/**
 * Tells the user how the derivative regeneration from a config save went. The server
 * waits a bounded time and may answer `running`, so that case is followed until done,
 * by RegenerationWatcher, also after the user has left the page.
 */
export function useRegenerationReport(projectId: string | undefined, position?: NotificationPosition) {
  const regenerating = useSyncExternalStore(
    subscribeToWatches,
    () => projectId !== undefined && watches.has(projectId),
  );

  const report = useCallback((status: RegenerationStatus | undefined) => {
    if (!status) return;
    if (status.status === 'running' || status.status === 'queued') {
      if (projectId) setWatches(new Map(watches).set(projectId, { since: Date.now(), position }));
      notifications.show({
        position,
        title: 'Updating derivatives',
        message: 'This is still running in the background. You can keep working.',
        color: 'blue',
      });
      return;
    }
    announceRegeneration(status, position);
  }, [projectId, position]);

  return { report, regenerating };
}
