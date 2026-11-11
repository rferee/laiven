import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { notifications } from '@mantine/notifications';
import { logout } from '@/api/auth';
import { announceSessionChange, forgetSessionUser } from '@/api/session';
import { forgetRegenerationWatches } from '@/hooks/useRegenerationReport';
import { getApiErrorMessage } from '@/utils/errors';

/**
 * Shared logout mutation. Clears the React Query cache and redirects to the login
 * page on success. On failure the session may still be active, so it says so and
 * stays put for another try.
 *
 * Usage:
 *   const logoutMutation = useLogout();
 *   logoutMutation.mutate();
 */
export function useLogout() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  return useMutation({
    mutationFn: logout,
    onSuccess: () => {
      forgetSessionUser();
      forgetRegenerationWatches();
      queryClient.clear();
      announceSessionChange({ type: 'logout' });
      navigate('/login');
    },
    onError: (err) => {
      notifications.show({
        title: 'You are still signed in',
        message: getApiErrorMessage(err, 'Signing out failed, so your session is still active. Please try again.'),
        color: 'red',
      });
    },
  });
}
