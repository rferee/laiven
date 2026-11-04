import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Container,
  Title,
  Text,
  Card,
  Group,
  Stack,
  Badge,
  Button,
  TextInput,
  PasswordInput,
  Alert,
  Anchor,
  Box,
  Divider,
} from '@mantine/core';
import { useForm } from '@mantine/form';
import { notifications } from '@mantine/notifications';
import {
  IconUser,
  IconLock,
  IconArrowLeft,
  IconAlertCircle,
} from '@tabler/icons-react';
import { AUTH_QUERY_KEY, useAuth } from '@/hooks/useAuth';
import { updateProfile, type User } from '@/api/auth';
import { getApiErrorCode, getApiErrorMessage, getApiErrorStatus, getApiFieldErrors } from '@/utils/errors';
import { instanceRoleColor, instanceRoleLabel } from '@/utils/roles';
import { requiredText, validateConfirmPassword, validatePassword } from '@/utils/validation';
import ApiKeysCard from './Profile/ApiKeys/ApiKeysCard';
import TopBar from '@/components/TopBar';

export default function ProfilePage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const [passwordError, setPasswordError] = useState<string | null>(null);

  const profileForm = useForm({
    initialValues: {
      displayName: user?.displayName ?? '',
    },
    validate: {
      displayName: requiredText('Display name'),
    },
  });

  const passwordForm = useForm({
    initialValues: {
      currentPassword: '',
      newPassword: '',
      confirmPassword: '',
    },
    validate: {
      currentPassword: (v) => (v.length < 1 ? 'Current password is required' : null),
      newPassword: (v) => validatePassword(v, 'New password'),
      confirmPassword: (v, values) => validateConfirmPassword(values.newPassword)(v),
    },
  });

  const profileMutation = useMutation({
    mutationFn: (values: { displayName: string }) =>
      updateProfile({ displayName: values.displayName.trim() }),
    onSuccess: (updated: User) => {
      queryClient.setQueryData(AUTH_QUERY_KEY, updated);
      notifications.show({
        title: 'Profile updated',
        message: 'Your display name has been saved.',
        color: 'green',
      });
    },
    onError: (err: unknown) => {
      // A 401 has already opened the sign-in dialog.
      if (getApiErrorStatus(err) === 401) return;
      notifications.show({
        title: 'Error',
        message: getApiErrorMessage(err, 'Failed to update profile.'),
        color: 'red',
      });
    },
  });

  const passwordMutation = useMutation({
    mutationFn: (values: { currentPassword: string; newPassword: string }) =>
      updateProfile({ currentPassword: values.currentPassword, newPassword: values.newPassword }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: AUTH_QUERY_KEY });
      // The server has just deleted them, and the list is on this page.
      queryClient.invalidateQueries({ queryKey: ['api-keys'] });
      passwordForm.reset();
      setPasswordError(null);
      notifications.show({
        title: 'Password changed',
        message: 'Your other sessions have been signed out and your API keys revoked.',
        color: 'green',
      });
    },
    onError: (err: unknown) => {
      setPasswordError(null);
      if (getApiErrorStatus(err) === 401) return;
      // Each problem shows once: on the field it belongs to, or above the form.
      const message = getApiErrorMessage(err, 'Failed to change password.');
      const fieldErrors = getApiFieldErrors(err);
      if (getApiErrorCode(err) === 'INVALID_CURRENT_PASSWORD') {
        passwordForm.setFieldError('currentPassword', message);
      } else if (Object.keys(fieldErrors).length > 0) {
        passwordForm.setErrors(fieldErrors);
      } else {
        setPasswordError(message);
      }
    },
  });

  return (
    <Box mih="100vh" bg="var(--mantine-color-body)">
      <TopBar />

      {/* Main content */}
      <Container size="lg" py="xl">
        <Stack gap="lg">
          <Anchor
            size="sm"
            onClick={(e) => {
              e.preventDefault();
              navigate('/');
            }}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
          >
            <IconArrowLeft size={14} />
            Back to Dashboard
          </Anchor>

          <Group gap="sm">
            <IconUser size={28} stroke={1.5} />
            <Title order={2}>Profile</Title>
          </Group>
          <Text c="dimmed" size="sm">
            Manage your account settings.
          </Text>

          {/* Account Info Card */}
          <Card withBorder radius="md" padding="lg">
            <Stack gap="md">
              <Title order={4}>Account Information</Title>
              <Divider />

              <Group gap="lg" align="flex-start">
                <Text size="sm" fw={500} w={120} pt={6}>
                  Email
                </Text>
                <TextInput
                  value={user?.email ?? ''}
                  readOnly
                  disabled
                  style={{ flex: 1 }}
                />
              </Group>

              <Group gap="lg" align="flex-start">
                <Text size="sm" fw={500} w={120} pt={6}>
                  Role
                </Text>
                <Badge variant="light" color={instanceRoleColor(user?.role ?? '')} size="lg">
                  {instanceRoleLabel(user?.role ?? '')}
                </Badge>
              </Group>

              <form
                onSubmit={profileForm.onSubmit((values) => profileMutation.mutate(values))}
                noValidate
              >
                <Stack gap="md">
                  <Group gap="lg" align="flex-start">
                    <Text size="sm" fw={500} w={120} pt={6}>
                      Display Name
                    </Text>
                    <TextInput
                      placeholder="Your display name"
                      style={{ flex: 1 }}
                      {...profileForm.getInputProps('displayName')}
                    />
                  </Group>

                  <Group justify="flex-end">
                    <Button type="submit" loading={profileMutation.isPending}>
                      Save
                    </Button>
                  </Group>
                </Stack>
              </form>
            </Stack>
          </Card>

          {/* Change Password Card */}
          <Card withBorder radius="md" padding="lg">
            <form
              onSubmit={passwordForm.onSubmit((values) => passwordMutation.mutate(values))}
              noValidate
            >
              <Stack gap="md">
                <Title order={4}>Change Password</Title>
                <Divider />

                {passwordError && (
                  <Alert
                    icon={<IconAlertCircle size={18} />}
                    color="red"
                    variant="light"
                  >
                    {passwordError}
                  </Alert>
                )}

                <PasswordInput
                  label="Current Password"
                  placeholder="Enter your current password"
                  withAsterisk
                  {...passwordForm.getInputProps('currentPassword')}
                />

                <PasswordInput
                  label="New Password"
                  placeholder="Min. 8 characters"
                  withAsterisk
                  {...passwordForm.getInputProps('newPassword')}
                />

                <PasswordInput
                  label="Confirm New Password"
                  placeholder="Re-enter new password"
                  withAsterisk
                  {...passwordForm.getInputProps('confirmPassword')}
                />

                <Group justify="flex-end">
                  <Button
                    type="submit"
                    loading={passwordMutation.isPending}
                    leftSection={<IconLock size={16} />}
                  >
                    Change Password
                  </Button>
                </Group>
              </Stack>
            </form>
          </Card>
          <ApiKeysCard />
        </Stack>
      </Container>
    </Box>
  );
}
