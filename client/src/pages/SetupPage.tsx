import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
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
import { IconAlertCircle, IconSparkles } from '@tabler/icons-react';
import { setup, checkSetupStatus, isSessionCookieKept, SESSION_COOKIE_HELP } from '@/api/auth';
import AuthShell from '@/components/AuthShell';
import LoadErrorAlert from '@/components/LoadErrorAlert';
import { setSignedInUser } from '@/hooks/useAuth';
import { getApiErrorMessage } from '@/utils/errors';
import { requiredText, validateConfirmPassword, validateEmail, validatePassword } from '@/utils/validation';

export default function SetupPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cookieLost, setCookieLost] = useState(false);

  const {
    data: setupStatus,
    isLoading: statusLoading,
    isError: statusFailed,
    error: statusError,
    refetch: refetchStatus,
    isFetching: statusFetching,
  } = useQuery({
    queryKey: ['auth', 'setup-status'],
    queryFn: checkSetupStatus,
  });

  const form = useForm({
    initialValues: {
      email: '',
      displayName: '',
      password: '',
      confirmPassword: '',
    },
    validate: {
      email: validateEmail,
      displayName: requiredText('Display name'),
      password: (value) => validatePassword(value),
      confirmPassword: (value, values) => validateConfirmPassword(values.password)(value),
    },
  });

  useEffect(() => {
    if (!cookieLost && !statusLoading && setupStatus && !setupStatus.needsSetup) {
      navigate('/login', { replace: true });
    }
  }, [cookieLost, setupStatus, statusLoading, navigate]);

  const handleSubmit = async (values: {
    email: string;
    displayName: string;
    password: string;
    confirmPassword: string;
  }) => {
    setLoading(true);
    setError(null);
    try {
      const user = await setup({
        email: values.email.trim(),
        displayName: values.displayName.trim(),
        password: values.password,
      });
      const cookieKept = await isSessionCookieKept();
      setCookieLost(!cookieKept);
      if (cookieKept) setSignedInUser(queryClient, user);
      queryClient.setQueryData(['auth', 'setup-status'], { needsSetup: false });
      if (cookieKept) navigate('/', { replace: true });
    } catch (err: unknown) {
      setError(getApiErrorMessage(err, 'Setup failed. Please try again.'));
      // Someone else may have finished setup while this form was open.
      void refetchStatus();
    } finally {
      setLoading(false);
    }
  };

  // The account exists, so this form can't be sent again.
  if (cookieLost) {
    return (
      <AuthShell title="Welcome to Laiven" maxWidth={460}>
        <Stack gap="md">
          <Alert icon={<IconAlertCircle size={18} />} color="red" variant="light" title="Administrator account created">
            {SESSION_COOKIE_HELP}
          </Alert>
          <Button fullWidth onClick={() => navigate('/login', { replace: true })}>
            Go to sign in
          </Button>
        </Stack>
      </AuthShell>
    );
  }

  if (statusLoading || (setupStatus && !setupStatus.needsSetup)) {
    return null;
  }

  // Without an answer, this may be an instance that is already set up.
  if (statusFailed && !setupStatus) {
    return (
      <AuthShell title="Welcome to Laiven" maxWidth={460}>
        <LoadErrorAlert
          error={statusError}
          fallback="Could not check whether this instance is set up."
          onRetry={() => refetchStatus()}
          retrying={statusFetching}
        />
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Welcome to Laiven" maxWidth={460}>
      <Alert
        icon={<IconSparkles size={18} />}
        color="atlantis"
        variant="light"
        mb="lg"
      >
        <Text size="sm">
          This is the first-time setup. Create your administrator account to get started.
        </Text>
      </Alert>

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
            placeholder="admin@example.com"
            autoComplete="email"
            autoCapitalize="none"
            autoFocus
            withAsterisk
            {...form.getInputProps('email')}
          />
          <TextInput
            label="Display Name"
            placeholder="Your name"
            autoComplete="name"
            withAsterisk
            {...form.getInputProps('displayName')}
          />
          <PasswordInput
            label="Password"
            placeholder="Min. 8 characters"
            autoComplete="new-password"
            withAsterisk
            {...form.getInputProps('password')}
          />
          <PasswordInput
            label="Confirm Password"
            placeholder="Re-enter your password"
            autoComplete="new-password"
            withAsterisk
            {...form.getInputProps('confirmPassword')}
          />
          <Button
            type="submit"
            fullWidth
            loading={loading}
            mt="xs"
            size="md"
          >
            Create Admin Account
          </Button>
        </Stack>
      </form>
    </AuthShell>
  );
}
