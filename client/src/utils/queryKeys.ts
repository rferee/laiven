/**
 * React Query keys that more than one page shares. Each key has one query function
 * and so one data shape: see hooks/useProjectConfig.ts.
 */
export const queryKeys = {
  attributes: (projectId: string | undefined) => ['projects', projectId, 'attributes'] as const,
  derivativeTypes: (projectId: string | undefined) => ['projects', projectId, 'derivative-types'] as const,
};
