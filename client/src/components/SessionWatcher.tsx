import { useEffect, useState } from 'react';
import { Alert, Button, Group, Modal, PasswordInput, Stack, Text, TextInput } from '@mantine/core';
import { useForm } from '@mantine/form';
import { notifications, notificationsStore } from '@mantine/notifications';
import { useQueryClient } from '@tanstack/react-query';
import { IconAlertCircle } from '@tabler/icons-react';
import { login } from '@/api/auth';
import { announceSessionChange, getSessionState, markSessionExpired, subscribeToSessionChanges } from '@/api/session';
import { AUTH_QUERY_KEY, reloadAsNewUser, setSignedInUser, useSessionState } from '@/hooks/useAuth';
import { getApiErrorMessage } from '@/utils/errors';
import { appUrl, currentAppPath, loginPath } from '@/utils/navigation';
import { validateEmail } from '@/utils/validation';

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
        // Other tabs still hold the previous user's data, on what is now this user's cookie.
        announceSessionChange({ type: 'login', userId: user.id });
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

  // Pages report their failures with toasts, which draw above this dialog. A failure
  // while it is open is the session ending, which the dialog already says. The API
  // client marks the session before any caller sees the error, so this is never late.
  useEffect(() => {
    const unsubscribe = notificationsStore.subscribe((state) => {
      if (!getSessionState().expired) return;
      for (const toast of state.notifications) {
        if (toast.color === 'red' && toast.id) notifications.hide(toast.id);
      }
    });
    return () => {
      unsubscribe();
    };
  }, []);

  // Escape would also close a page dialog behind this one, and lose what was typed in
  // it. This listener is older than any page dialog's, so it runs first.
  useEffect(() => {
    const swallowEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && getSessionState().expired) event.stopImmediatePropagation();
    };
    window.addEventListener('keydown', swallowEscape, { capture: true });
    return () => window.removeEventListener('keydown', swallowEscape, { capture: true });
  }, []);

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
          // The dialog stays up until /auth/me has answered, which clears it. A page whose
          // auth query is empty would otherwise go to the login page and lose its draft.
          void queryClient.refetchQueries({ queryKey: AUTH_QUERY_KEY }).then(() => {
            if (!getSessionState().expired) queryClient.invalidateQueries();
          });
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
      // Above any page dialog that is open, and above the toasts.
      zIndex={500}
      overlayProps={{ backgroundOpacity: 0.95, blur: 8 }}
    >
      {expired && <SessionExpiredForm email={user?.email ?? ''} />}
    </Modal>
  );
}
