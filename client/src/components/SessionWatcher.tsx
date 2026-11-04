import { useEffect, useState } from 'react';
import { Alert, Button, Group, Modal, PasswordInput, Stack, Text, TextInput } from '@mantine/core';
import { useForm } from '@mantine/form';
import { useQueryClient } from '@tanstack/react-query';
import { IconAlertCircle } from '@tabler/icons-react';
import { login } from '@/api/auth';
import { clearSessionExpired, getSessionState, markSessionExpired, subscribeToSessionChanges } from '@/api/session';
import { AUTH_QUERY_KEY, setSignedInUser, useSessionState } from '@/hooks/useAuth';
import { getApiErrorMessage } from '@/utils/errors';
import { appUrl, currentAppPath, loginPath } from '@/utils/navigation';
import { validateEmail } from '@/utils/validation';

/** Leave the page and everything in memory, so one user's data can't reach another. */
function reloadAsNewUser() {
  window.location.assign(appUrl('/'));
}

function SessionExpiredForm({ email }: { email: string }) {
  const queryClient = useQueryClient();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const form = useForm({
    initialValues: { email, password: '' },
    validate: {
      email: validateEmail,
      password: (value) => (!value ? 'Password is required' : null),
    },
  });

  const handleSubmit = async (values: { email: string; password: string }) => {
    setLoading(true);
    setError(null);
    try {
      const previous = getSessionState().user;
      const user = await login(values.email.trim(), values.password);
      if (previous && previous.id !== user.id) {
        reloadAsNewUser();
        return;
      }
      setSignedInUser(queryClient, user);
      // Everything that failed while signed out loads again. Forms keep what was typed.
      queryClient.invalidateQueries();
    } catch (err) {
      setError(getApiErrorMessage(err, 'Sign in failed. Please try again.'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <form onSubmit={form.onSubmit(handleSubmit)} noValidate>
      <Stack gap="md">
        <Text size="sm">
          Sign in again to carry on. Your unsaved changes on this page are still here, so you can
          save them afterwards.
        </Text>
        {error && (
          <Alert icon={<IconAlertCircle size={18} />} color="red" variant="light">
            {error}
          </Alert>
        )}
        <TextInput label="Email" type="email" autoComplete="email" autoCapitalize="none" {...form.getInputProps('email')} />
        <PasswordInput label="Password" autoComplete="current-password" data-autofocus {...form.getInputProps('password')} />
        <Group justify="space-between">
          <Button
            variant="default"
            onClick={() => window.location.assign(appUrl(loginPath(currentAppPath(), { expired: true })))}
          >
            Sign out
          </Button>
          <Button type="submit" loading={loading}>
            Sign in
          </Button>
        </Group>
      </Stack>
    </form>
  );
}

/**
 * Handles a session ending while the app is open. A sign-in dialog opens over the
 * page instead of a reload to the login screen, which would lose unsaved work. The
 * backdrop is nearly opaque, because on a shared machine the data behind it
 * shouldn't stay readable. Signing in as someone else, or choosing Sign out, reloads.
 *
 * Also listens to other tabs, which share the session cookie.
 */
export default function SessionWatcher() {
  const queryClient = useQueryClient();
  const { user, expired } = useSessionState();

  useEffect(
    () =>
      subscribeToSessionChanges((message) => {
        if (message.type === 'logout') {
          markSessionExpired();
          return;
        }
        const known = getSessionState().user;
        if (known && known.id !== message.userId) {
          reloadAsNewUser();
        } else if (known) {
          clearSessionExpired();
          queryClient.invalidateQueries();
        } else {
          queryClient.invalidateQueries({ queryKey: AUTH_QUERY_KEY });
        }
      }),
    [queryClient],
  );

  return (
    <Modal
      opened={expired}
      onClose={() => {}}
      title="Your session has ended"
      centered
      withCloseButton={false}
      closeOnClickOutside={false}
      closeOnEscape={false}
      overlayProps={{ backgroundOpacity: 0.95, blur: 8 }}
    >
      {expired && <SessionExpiredForm email={user?.email ?? ''} />}
    </Modal>
  );
}
