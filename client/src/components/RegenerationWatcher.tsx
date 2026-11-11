import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getRegenerationStatus, invalidateWordLists } from '@/api/words';
import {
  announceRegeneration,
  stopWatchingRegeneration,
  useRegenerationWatches,
  type RegenerationWatch,
} from '@/hooks/useRegenerationReport';
import { getApiErrorStatus } from '@/utils/errors';

function ProjectRegenerationWatch({ projectId, watch }: { projectId: string; watch: RegenerationWatch }) {
  const queryClient = useQueryClient();
  const { data, dataUpdatedAt, error, errorUpdatedAt } = useQuery({
    queryKey: ['projects', projectId, 'regeneration-status'],
    queryFn: () => getRegenerationStatus(projectId),
    refetchInterval: 2000,
    staleTime: 0,
  });

  useEffect(() => {
    if (!data || dataUpdatedAt < watch.since) return;
    if (data.status === 'running' || data.status === 'queued') return;
    stopWatchingRegeneration(projectId);
    announceRegeneration(data, watch.position);
    // Words read while it ran may hold derivatives from before it.
    void invalidateWordLists(queryClient, projectId);
    void queryClient.invalidateQueries({ queryKey: ['word', projectId] });
    void queryClient.invalidateQueries({ queryKey: ['word-versions', projectId] });
  }, [data, dataUpdatedAt, watch, projectId, queryClient]);

  // A project that is gone, or closed to this user now, has nothing more to tell.
  useEffect(() => {
    if (!error || errorUpdatedAt < watch.since) return;
    const status = getApiErrorStatus(error);
    if (status === 403 || status === 404) stopWatchingRegeneration(projectId);
  }, [error, errorUpdatedAt, watch, projectId]);

  return null;
}

/** Follows each regeneration that a save left running, wherever the user goes meanwhile. */
export default function RegenerationWatcher() {
  const watches = useRegenerationWatches();
  return (
    <>
      {[...watches].map(([projectId, watch]) => (
        <ProjectRegenerationWatch key={projectId} projectId={projectId} watch={watch} />
      ))}
    </>
  );
}
