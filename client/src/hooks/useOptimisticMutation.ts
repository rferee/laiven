import { useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { notifications } from '@mantine/notifications';
import { getApiErrorMessage } from '@/utils/errors';

interface OptimisticMutationOptions<TData, TVariables, TResult> {
  queryKey: QueryKey;
  mutationFn: (variables: TVariables) => Promise<TResult>;
  /** The cached list as it should look once this succeeds. */
  apply: (current: TData, variables: TVariables) => TData;
  errorMessage: string;
  /** Other lists that hold the same data, refreshed afterwards. */
  alsoInvalidate?: QueryKey[];
  onSuccess?: (result: TResult) => void;
}

/**
 * Changes the list on screen straight away. On failure it goes back, and the user is
 * told why, rather than a row just snapping back.
 */
export function useOptimisticMutation<TData, TVariables, TResult = unknown>({
  queryKey,
  mutationFn,
  apply,
  errorMessage,
  alsoInvalidate = [],
  onSuccess,
}: OptimisticMutationOptions<TData, TVariables, TResult>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onMutate: async (variables: TVariables) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<TData>(queryKey);
      if (previous !== undefined) queryClient.setQueryData<TData>(queryKey, apply(previous, variables));
      return { previous };
    },
    onError: (err, _variables, context) => {
      if (context?.previous !== undefined) queryClient.setQueryData(queryKey, context.previous);
      notifications.show({ title: 'Error', message: getApiErrorMessage(err, errorMessage), color: 'red' });
    },
    onSuccess,
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey });
      for (const key of alsoInvalidate) queryClient.invalidateQueries({ queryKey: key });
    },
  });
}
