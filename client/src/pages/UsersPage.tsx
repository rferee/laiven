import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Anchor,
  Box,
  Container,
  Title,
  Text,
  Button,
  Table,
  Group,
  Stack,
  Badge,
  ActionIcon,
  Modal,
  TextInput,
  PasswordInput,
  Select,
  Alert,
  Card,
  Tooltip,
} from '@mantine/core';
import { useForm } from '@mantine/form';
import { useIsMutating, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  IconPlus,
  IconEdit,
  IconTrash,
  IconAlertCircle,
  IconUsers,
  IconArrowLeft,
} from '@tabler/icons-react';
import { getUsers, createUser, updateUser, deleteUser } from '@/api/users';
import type { UserRecord, CreateUserData, UpdateUserData } from '@/api/users';
import { AUTH_QUERY_KEY, useAuth } from '@/hooks/useAuth';
import { getApiErrorMessage } from '@/utils/errors';
import { formatDate } from '@/utils/format';
import { INSTANCE_ROLE_OPTIONS, instanceRoleColor, instanceRoleLabel } from '@/utils/roles';
import { requiredText, validateEmail, validatePassword } from '@/utils/validation';
import TopBar from '@/components/TopBar';
import SkeletonList from '@/components/SkeletonList';
import EmptyStateCard from '@/components/EmptyStateCard';
import LoadErrorAlert from '@/components/LoadErrorAlert';

function CreateUserModal({
  opened,
  onClose,
}: {
  opened: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);

  const form = useForm<CreateUserData>({
    initialValues: {
      email: '',
      displayName: '',
      password: '',
      role: 'user',
    },
    validateInputOnBlur: true,
    validate: {
      email: validateEmail,
      displayName: requiredText('Display name'),
      password: (value) => validatePassword(value),
    },
  });

  const mutation = useMutation({
    mutationFn: (data: CreateUserData) => createUser(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['users'] });
      form.reset();
      setError(null);
      onClose();
    },
    onError: (err: unknown) => {
      setError(getApiErrorMessage(err, 'Failed to create user'));
    },
  });

  const handleClose = () => {
    // Its result would land in whatever this dialog holds by then.
    if (mutation.isPending) return;
    form.reset();
    setError(null);
    onClose();
  };

  return (
    <Modal
      opened={opened}
      onClose={handleClose}
      title="Create User"
      size="md"
      closeOnClickOutside={false}
    >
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

      <form
        onSubmit={form.onSubmit((values) =>
          mutation.mutate({ ...values, email: values.email.trim(), displayName: values.displayName.trim() }),
        )}
        noValidate
      >
        <Stack gap="md">
          <TextInput
            label="Email"
            type="email"
            autoCapitalize="none"
            placeholder="user@example.com"
            withAsterisk
            {...form.getInputProps('email')}
          />
          <TextInput
            label="Display Name"
            placeholder="John Doe"
            withAsterisk
            {...form.getInputProps('displayName')}
          />
          <PasswordInput
            label="Password"
            placeholder="Min. 8 characters"
            withAsterisk
            {...form.getInputProps('password')}
          />
          <Select
            label="Role"
            data={INSTANCE_ROLE_OPTIONS}
            allowDeselect={false}
            {...form.getInputProps('role')}
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={handleClose}>
              Cancel
            </Button>
            <Button type="submit" loading={mutation.isPending}>
              Create User
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

const EDIT_USER_MUTATION_KEY = ['users', 'update'];

type EditUserValues = Required<Pick<UpdateUserData, 'email' | 'displayName' | 'password' | 'role'>>;

// Rendered only while a user is selected and keyed by user, so its fields always
// start from that user and a cancelled edit can't reach a later save.
function EditUserForm({ user, onClose }: { user: UserRecord; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { user: currentUser } = useAuth();
  const isSelf = currentUser?.id === user.id;
  const [error, setError] = useState<string | null>(null);

  const form = useForm<EditUserValues>({
    initialValues: {
      email: user.email,
      displayName: user.displayName,
      password: '',
      role: user.role,
    },
    validateInputOnBlur: true,
    validate: {
      email: validateEmail,
      displayName: requiredText('Display name'),
      password: (value) => (value ? validatePassword(value) : null),
    },
  });

  const mutation = useMutation({
    mutationKey: EDIT_USER_MUTATION_KEY,
    mutationFn: (data: UpdateUserData) => updateUser(user.id, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['users'] });
      // The menu shows the signed-in user's own name and role.
      if (isSelf) queryClient.invalidateQueries({ queryKey: AUTH_QUERY_KEY });
      onClose();
    },
    onError: (err: unknown) => {
      setError(getApiErrorMessage(err, 'Failed to update user'));
    },
  });

  const handleSubmit = (values: EditUserValues) => {
    const email = values.email.trim();
    const displayName = values.displayName.trim();
    const updates: UpdateUserData = {};
    if (email !== user.email) updates.email = email;
    if (displayName !== user.displayName) updates.displayName = displayName;
    if (values.role !== user.role) updates.role = values.role;
    if (values.password) updates.password = values.password;
    if (Object.keys(updates).length === 0) {
      onClose();
      return;
    }
    setError(null);
    mutation.mutate(updates);
  };

  return (
    <>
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
            autoCapitalize="none"
            placeholder="user@example.com"
            withAsterisk
            {...form.getInputProps('email')}
          />
          <TextInput
            label="Display Name"
            placeholder="John Doe"
            withAsterisk
            {...form.getInputProps('displayName')}
          />
          <PasswordInput
            label="New Password"
            placeholder="Leave blank to keep current"
            autoComplete="new-password"
            description="Setting one signs this user out everywhere and revokes their API keys."
            {...form.getInputProps('password')}
          />
          <Select
            label="Role"
            data={INSTANCE_ROLE_OPTIONS}
            allowDeselect={false}
            disabled={isSelf}
            description={isSelf ? 'Another administrator has to change your own role.' : undefined}
            {...form.getInputProps('role')}
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose} disabled={mutation.isPending}>
              Cancel
            </Button>
            <Button type="submit" loading={mutation.isPending}>
              Save Changes
            </Button>
          </Group>
        </Stack>
      </form>
    </>
  );
}

function EditUserModal({
  onClose,
  user,
}: {
  onClose: () => void;
  user: UserRecord | null;
}) {
  // The save closes this dialog when it finishes. Closed by hand before then, another
  // user's edit could be open by that time, and it would close that one.
  const saving = useIsMutating({ mutationKey: EDIT_USER_MUTATION_KEY }) > 0;
  return (
    <Modal
      opened={!!user}
      onClose={() => {
        if (!saving) onClose();
      }}
      title="Edit User"
      size="md"
      closeOnClickOutside={false}
    >
      {user && <EditUserForm key={user.id} user={user} onClose={onClose} />}
    </Modal>
  );
}

function DeleteUserModal({
  opened,
  onClose,
  user,
}: {
  opened: boolean;
  onClose: () => void;
  user: UserRecord | null;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: () => deleteUser(user!.id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['users'] });
      setError(null);
      onClose();
    },
    onError: (err: unknown) => {
      setError(getApiErrorMessage(err, 'Failed to deactivate user'));
    },
  });

  const handleClose = () => {
    if (mutation.isPending) return;
    setError(null);
    onClose();
  };

  return (
    <Modal opened={opened} onClose={handleClose} title="Deactivate User" size="sm">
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

      <Stack gap="md">
        <Text size="sm">
          Are you sure you want to deactivate{' '}
          <Text span fw={600}>
            {user?.displayName}
          </Text>{' '}
          ({user?.email})?
        </Text>
        <Alert color="sunset" variant="light" icon={<IconAlertCircle size={16} />}>
          The user will lose access immediately. Laiven has no way to reactivate an
          account afterwards.
        </Alert>
        <Group justify="flex-end">
          <Button variant="default" onClick={handleClose}>
            Cancel
          </Button>
          <Button
            color="red"
            onClick={() => mutation.mutate()}
            loading={mutation.isPending}
          >
            Deactivate User
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export default function UsersPage() {
  const navigate = useNavigate();

  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [editUser, setEditUser] = useState<UserRecord | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<UserRecord | null>(null);
  const { user: currentUser } = useAuth();

  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['users'],
    queryFn: getUsers,
  });

  const users = data?.items || [];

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

          <Group justify="space-between" align="center">
            <Group gap="sm">
              <IconUsers size={28} stroke={1.5} />
              <Title order={2}>Users</Title>
            </Group>
            <Button
              size="sm"
              leftSection={<IconPlus size={16} />}
              onClick={() => setCreateModalOpen(true)}
            >
              Create User
            </Button>
          </Group>
          <Text c="dimmed" size="sm">
            Manage accounts that can sign in to this Laiven instance.
          </Text>

          {isLoading ? (
            <SkeletonList height={52} />
          ) : error && !data ? (
            <LoadErrorAlert
              error={error}
              fallback="Failed to load users. Make sure you have administrator permissions."
              onRetry={() => refetch()}
              retrying={isFetching}
            />
          ) : users.length === 0 ? (
            <EmptyStateCard
              icon={<IconUsers size={48} stroke={1} color="var(--mantine-color-dimmed)" />}
              title="No users found"
              description="Create your first user to get started."
              action={{
                label: 'Create user',
                icon: <IconPlus size={16} />,
                onClick: () => setCreateModalOpen(true),
              }}
            />
          ) : (
            <Card withBorder radius="md" p={0}>
              <Table highlightOnHover>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Name</Table.Th>
                    <Table.Th>Email</Table.Th>
                    <Table.Th>Role</Table.Th>
                    <Table.Th>Created</Table.Th>
                    <Table.Th w={100}>Actions</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {users.map((user) => (
                    <Table.Tr key={user.id}>
                      <Table.Td>
                        <Text fw={500} size="sm">
                          {user.displayName}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Text size="sm" c="dimmed">
                          {user.email}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Badge color={instanceRoleColor(user.role)} variant="light" size="sm">
                          {instanceRoleLabel(user.role)}
                        </Badge>
                      </Table.Td>
                      <Table.Td>
                        <Text size="sm" c="dimmed">
                          {formatDate(user.createdAt)}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Group gap={4}>
                          <Tooltip label="Edit user">
                            <ActionIcon
                              variant="subtle"
                              size="sm"
                              color="blue"
                              aria-label={`Edit ${user.displayName}`}
                              onClick={() => setEditUser(user)}
                            >
                              <IconEdit size={14} />
                            </ActionIcon>
                          </Tooltip>
                          {user.id !== currentUser?.id && (
                            <Tooltip label="Deactivate user">
                              <ActionIcon
                                variant="subtle"
                                size="sm"
                                color="red"
                                aria-label={`Deactivate ${user.displayName}`}
                                onClick={() => setDeleteTarget(user)}
                              >
                                <IconTrash size={14} />
                              </ActionIcon>
                            </Tooltip>
                          )}
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Card>
          )}
        </Stack>
      </Container>

      <CreateUserModal
        opened={createModalOpen}
        onClose={() => setCreateModalOpen(false)}
      />
      <EditUserModal
        onClose={() => setEditUser(null)}
        user={editUser}
      />
      <DeleteUserModal
        opened={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        user={deleteTarget}
      />
    </Box>
  );
}
