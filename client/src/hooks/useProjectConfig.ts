import { useQuery } from '@tanstack/react-query';
import { getAttributes } from '@/api/attributes';
import { getDerivativeTypes } from '@/api/derivative-types';
import { queryKeys } from '@/utils/queryKeys';

/** A project's attributes, cached once however many pages read them. */
export function useAttributes(projectId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.attributes(projectId),
    queryFn: () => getAttributes(projectId!),
    enabled: !!projectId,
  });
}

/** A project's derivative types, cached once however many pages read them. */
export function useDerivativeTypes(projectId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.derivativeTypes(projectId),
    queryFn: () => getDerivativeTypes(projectId!),
    enabled: !!projectId,
  });
}
