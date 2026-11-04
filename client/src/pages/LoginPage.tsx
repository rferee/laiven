import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  TextInput,
  PasswordInput,
  Button,
  Text,
  Stack,
  Alert,
} from '@mantine/core';
import { useForm } from '@mantine/form';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { IconAlertCircle, IconClockExclamation } from '@tabler/icons-react';
import { login, checkSetupStatus, isSessionCookieKept, SESSION_COOKIE_HELP } from '@/api/auth';
import AuthShell from '@/components/AuthShell';
import { setSignedInUser, useAuth } from '@/hooks/useAuth';
import { getApiErrorMessage } from '@/utils/errors';
import { safeReturnPath } from '@/utils/navigation';
import { validateEmail } from '@/utils/validation';

export default function LoginPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { isAuthenticated, isLoading: authLoading } = useAuth();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchParams] = useSearchParams();
  const [expiredBannerDismissed, setExpiredBannerDismissed] = useState(false);
  const showExpiredBanner = searchParams.get('expired') === '1' && !expiredBannerDismissed;
  const returnTo = safeReturnPath(searchParams.get('returnTo')) ?? '/';

  const { data: setupStatus } = useQuery({
    queryKey: ['auth', 'setup-status'],
    queryFn: checkSetupStatus,
  });

  const form = useForm({
    initialValues: {
      email: '',
      password: '',
    },
    validate: {
      email: validateEmail,
      password: (value) => (!value ? 'Password is required' : null),
    },
  });

  useEffect(() => {
    if (setupStatus?.needsSetup) {
      navigate('/setup', { replace: true });
    }
  }, [setupStatus, navigate]);

  // Also what moves on after a successful sign-in below.
  useEffect(() => {
    if (!authLoading && isAuthenticated) {
      navigate(returnTo, { replace: true });
    }
  }, [isAuthenticated, authLoading, navigate, returnTo]);

  const handleSubmit = async (values: { email: string; password: string }) => {
    setLoading(true);
    setError(null);
    try {
      const user = await login(values.email.trim(), values.password);
      if (await isSessionCookieKept()) {
        setSignedInUser(queryClient, user);
      } else {
        setError(SESSION_COOKIE_HELP);
      }
    } catch (err: unknown) {
      setError(getApiErrorMessage(err, 'Login failed. Please try again.'));
    } finally {
      setLoading(false);
    }
  };

  if (authLoading || setupStatus?.needsSetup) {
    return null;
  }

  return (
    <AuthShell title="Laiven" subtitle="Sign in to your account" showVersion>
      {showExpiredBanner && (
        <Alert
          icon={<IconClockExclamation size={18} />}
          color="sunset"
          variant="light"
          mb="md"
          onClose={() => setExpiredBannerDismissed(true)}
          withCloseButton
        >
          Your session has expired. Please sign in again.
        </Alert>
      )}

      {error && (
        <Alert
          icon={<IconAlertCircle size={18} />}
          color="red"
          variant="light"
          mb="md"
          onClose={() => setError(null)}
          withCloseButton
        >
          {error}
        </Alert>
      )}

      <form onSubmit={form.onSubmit(handleSubmit)} noValidate>
        <Stack gap="md">
          <TextInput
            label="Email"
            type="email"
            placeholder="you@example.com"
            autoComplete="email"
            autoCapitalize="none"
            data-autofocus
            autoFocus
            {...form.getInputProps('email')}
          />
          <PasswordInput
            label="Password"
            placeholder="Your password"
            autoComplete="current-password"
            {...form.getInputProps('password')}
          />
          <Button
            type="submit"
            fullWidth
            loading={loading}
            mt="xs"
            size="md"
          >
            Sign in
          </Button>
          <Text c="dimmed" size="xs" ta="center">
            Forgot password? Contact your instance administrator.
          </Text>
        </Stack>
      </form>
    </AuthShell>
  );
}
