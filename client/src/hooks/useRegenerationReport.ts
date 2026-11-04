import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { notifications } from '@mantine/notifications';
import { getRegenerationStatus, type RegenerationStatus } from '@/api/words';

type NotificationPosition = Parameters<typeof notifications.show>[0]['position'];

function announce(status: RegenerationStatus, position: NotificationPosition) {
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

/**
 * Tells the user how the derivative regeneration from a config save went. The server
 * waits a bounded time and may answer `running`, so that case is followed until done.
 */
export function useRegenerationReport(projectId: string | undefined, position?: NotificationPosition) {
  const [watching, setWatching] = useState(false);
  const watchStarted = useRef(0);

  const { data, dataUpdatedAt } = useQuery({
    queryKey: ['projects', projectId, 'regeneration-status'],
    queryFn: () => getRegenerationStatus(projectId!),
    enabled: !!projectId && watching,
    refetchInterval: watching ? 2000 : false,
    staleTime: 0,
  });

  useEffect(() => {
    if (!watching || !data || dataUpdatedAt < watchStarted.current) return;
    if (data.status === 'running' || data.status === 'queued') return;
    setWatching(false);
    announce(data, position);
  }, [watching, data, dataUpdatedAt, position]);

  const report = useCallback((status: RegenerationStatus | undefined) => {
    if (!status) return;
    if (status.status === 'running' || status.status === 'queued') {
      watchStarted.current = Date.now();
      setWatching(true);
      notifications.show({
        position,
        title: 'Updating derivatives',
        message: 'This is still running in the background. You can keep working.',
        color: 'blue',
      });
      return;
    }
    announce(status, position);
  }, [position]);

  return { report, regenerating: watching };
}
