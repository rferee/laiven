import { useEffect, useRef, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Title,
  Text,
  TextInput,
  Textarea,
  Button,
  Group,
  Stack,
  Card,
  Table,
  Badge,
  Select,
  Modal,
  ActionIcon,
  Alert,
  Skeleton,
  Loader,
} from '@mantine/core';
import { useForm } from '@mantine/form';
import { useDebouncedValue } from '@mantine/hooks';
import { modals } from '@mantine/modals';
import { notifications } from '@mantine/notifications';
import {
  IconTrash,
  IconAlertTriangle,
  IconUserPlus,
  IconCheck,
  IconSettings,
} from '@tabler/icons-react';
import {
  getProject,
  updateProject,
  deleteProject,
  getProjectMembers,
  searchMemberCandidates,
  addProjectMember,
  updateMemberRole,
  removeMember,
  type MemberCandidate,
  type Project,
  type ProjectMember,
  type UpdateProjectData,
} from '@/api/projects';
import LoadErrorAlert from '@/components/LoadErrorAlert';
import { useAuth } from '@/hooks/useAuth';
import PageHeader from '@/components/PageHeader';
import SkeletonList from '@/components/SkeletonList';
import { getApiErrorMessage, getApiErrorStatus } from '@/utils/errors';
import { PROJECT_ROLE_OPTIONS, projectRoleColor, projectRoleLabel } from '@/utils/roles';
import { requiredText } from '@/utils/validation';

const MIN_CANDIDATE_SEARCH_LENGTH = 2;

function showError(err: unknown, fallback: string) {
  // A 401 has already opened the sign-in dialog.
  if (getApiErrorStatus(err) === 401) return;
  notifications.show({
    title: 'Error',
    message: getApiErrorMessage(err, fallback),
    color: 'red',
  });
}

type ProjectFormValues = { name: string; description: string };

// Keyed by project in the page, so it starts from that project. A refetch updates only
// the fields with no unsaved edit and a save sends only the edited fields, so neither
// undoes what another admin changed in the meantime.
function ProjectGeneralForm({ project, canManage }: { project: Project; canManage: boolean }) {
  const queryClient = useQueryClient();
  const name = project.name;
  const description = project.description ?? '';
  // What the server last said. A field that differs from it holds an edit.
  const server = useRef<ProjectFormValues>({ name, description });

  const form = useForm<ProjectFormValues>({
    initialValues: { name, description },
    validate: { name: requiredText('Project name') },
  });

  useEffect(() => {
    const previous = server.current;
    server.current = { name, description };
    const current = form.getValues();
    if (current.name === previous.name) form.setFieldValue('name', name);
    if (current.description === previous.description) form.setFieldValue('description', description);
    // Only a change on the server should touch the fields.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, description]);

  const updateMutation = useMutation({
    mutationFn: (values: ProjectFormValues) => {
      const updates: UpdateProjectData = {};
      if (values.name !== server.current.name) updates.name = values.name.trim();
      // The same as creating a project with no description.
      if (values.description !== server.current.description) updates.description = values.description.trim() || null;
      return updateProject(project.id, updates);
    },
    onSuccess: (updated, sent) => {
      const saved = { name: updated.name, description: updated.description ?? '' };
      server.current = saved;
      // Anything typed during the save stays, as an edit.
      const current = form.getValues();
      if (current.name === sent.name) form.setFieldValue('name', saved.name);
      if (current.description === sent.description) form.setFieldValue('description', saved.description);
      queryClient.invalidateQueries({ queryKey: ['project', project.id] });
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      notifications.show({
        title: 'Saved',
        message: `Project "${updated.name}" updated.`,
        color: 'green',
        icon: <IconCheck size={16} />,
      });
    },
    onError: (err) => showError(err, 'Failed to update project.'),
  });

  const hasEdits = form.values.name !== server.current.name || form.values.description !== server.current.description;

  return (
    <form onSubmit={form.onSubmit((values) => updateMutation.mutate(values))} noValidate>
      <Stack gap="md">
        <TextInput
          label="Project Name"
          placeholder="Project name"
          withAsterisk={canManage}
          readOnly={!canManage}
          {...form.getInputProps('name')}
        />
        <Textarea
          label="Description"
          placeholder={canManage ? 'A brief description of your language' : undefined}
          minRows={3}
          readOnly={!canManage}
          {...form.getInputProps('description')}
        />
        {canManage ? (
          <Group justify="flex-end">
            <Button type="submit" disabled={!hasEdits} loading={updateMutation.isPending}>
              Save Changes
            </Button>
          </Group>
        ) : (
          <Text size="xs" c="dimmed">
            Only project admins can change these settings.
          </Text>
        )}
      </Stack>
    </form>
  );
}

// Mounted only while open, so each opening starts empty.
function AddMemberModal({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [debouncedSearch] = useDebouncedValue(search.trim(), 250);
  const [selected, setSelected] = useState<MemberCandidate | null>(null);

  const form = useForm({
    initialValues: {
      userId: '',
      role: 'editor' as ProjectMember['role'],
    },
    validate: {
      userId: (v) => (!v ? 'Select a user' : null),
    },
  });

  const candidateLabel = (c: MemberCandidate) => `${c.displayName} (${c.email})`;
  // Choosing an option puts its label in the search box, which isn't a new search.
  const isSearching =
    debouncedSearch.length >= MIN_CANDIDATE_SEARCH_LENGTH &&
    debouncedSearch !== (selected && candidateLabel(selected));

  const candidatesQuery = useQuery({
    queryKey: ['project', projectId, 'member-candidates', debouncedSearch],
    queryFn: () => searchMemberCandidates(projectId, debouncedSearch),
    enabled: isSearching,
  });

  const results = isSearching ? (candidatesQuery.data?.items ?? []) : [];
  // The chosen user stays an option, or the Select couldn't show its label.
  const options = [...(selected ? [selected] : []), ...results.filter((c) => c.id !== selected?.id)];

  let nothingFound = `Type at least ${MIN_CANDIDATE_SEARCH_LENGTH} characters of a name or email`;
  if (candidatesQuery.isError && isSearching) {
    nothingFound = getApiErrorMessage(candidatesQuery.error, 'Could not search for users.');
  } else if (candidatesQuery.isFetching && isSearching) {
    nothingFound = 'Searching...';
  } else if (isSearching) {
    nothingFound = 'No matching users who are not already members';
  }

  const addMemberMutation = useMutation({
    mutationFn: (values: { userId: string; role: ProjectMember['role'] }) =>
      addProjectMember(projectId, values),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['project', projectId, 'members'] });
      queryClient.removeQueries({ queryKey: ['project', projectId, 'member-candidates'] });
      onClose();
      notifications.show({
        title: 'Member added',
        message: 'The user has been added to the project.',
        color: 'green',
      });
    },
    onError: (err) => showError(err, 'Failed to add member.'),
  });

  return (
    <Modal opened onClose={onClose} title="Add Member" centered closeOnClickOutside={false}>
      <form onSubmit={form.onSubmit((values) => addMemberMutation.mutate(values))} noValidate>
        <Stack gap="md">
          <Select
            label="User"
            placeholder="Search by name or email"
            withAsterisk
            searchable
            data-autofocus
            data={options.map((c) => ({ value: c.id, label: candidateLabel(c) }))}
            // The server already filtered: the search also matches emails, and a label may differ.
            filter={({ options: all }) => all}
            searchValue={search}
            onSearchChange={setSearch}
            nothingFoundMessage={nothingFound}
            rightSection={candidatesQuery.isFetching && isSearching ? <Loader size="xs" /> : undefined}
            value={form.values.userId || null}
            error={form.errors.userId}
            onChange={(value) => {
              setSelected(options.find((c) => c.id === value) ?? null);
              form.setFieldValue('userId', value ?? '');
            }}
          />
          <Select
            label="Role"
            data={PROJECT_ROLE_OPTIONS}
            allowDeselect={false}
            withAsterisk
            {...form.getInputProps('role')}
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={addMemberMutation.isPending}>
              Add
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

// Mounted only while open, so the typed name never carries over.
function DeleteProjectModal({ project, onClose }: { project: Project; onClose: () => void }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [typedName, setTypedName] = useState('');

  const deleteMutation = useMutation({
    mutationFn: () => deleteProject(project.id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      notifications.show({
        title: 'Project deleted',
        message: `"${project.name}" has been deleted.`,
        color: 'orange',
      });
      navigate('/');
    },
    onError: (err) => showError(err, 'Failed to delete project.'),
  });

  return (
    <Modal opened onClose={onClose} title="Delete project" centered closeOnClickOutside={false}>
      <Stack gap="md">
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} />}>
          <strong>{project.name}</strong> will disappear for everyone, with all its words,
          configuration, rules, builders and version history. Laiven has no way to restore it,
          and the data stays in the database, so this does not erase it.
        </Alert>
        <TextInput
          label="Type the project name to confirm"
          placeholder={project.name}
          autoComplete="off"
          data-autofocus
          value={typedName}
          onChange={(event) => setTypedName(event.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            color="red"
            disabled={typedName !== project.name}
            loading={deleteMutation.isPending}
            onClick={() => deleteMutation.mutate()}
          >
            Delete project
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export default function ProjectSettingsPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  // Fetch project details
  const {
    data: project,
    isLoading: projectLoading,
    error: projectError,
    refetch: refetchProject,
    isFetching: projectFetching,
  } = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => getProject(projectId!),
    enabled: !!projectId,
  });

  // Fetch members
  const {
    data: membersData,
    isLoading: membersLoading,
    error: membersError,
    refetch: refetchMembers,
    isFetching: membersFetching,
  } = useQuery({
    queryKey: ['project', projectId, 'members'],
    queryFn: () => getProjectMembers(projectId!),
    enabled: !!projectId,
  });

  const members = membersData?.items ?? [];
  const isInstanceAdmin = user?.role === 'instance_admin';
  // Instance admins may not be members at all.
  const canManage = isInstanceAdmin || project?.role === 'project_admin';

  // Mutations
  const updateRoleMutation = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: ProjectMember['role'] }) =>
      updateMemberRole(projectId!, userId, role),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['project', projectId, 'members'] });
      notifications.show({
        title: 'Role updated',
        message: 'Member role has been changed.',
        color: 'green',
      });
    },
    onError: (err) => showError(err, 'Failed to change the role. The member keeps their current role.'),
  });

  const removeMemberMutation = useMutation({
    mutationFn: (userId: string) => removeMember(projectId!, userId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['project', projectId, 'members'] });
      notifications.show({
        title: 'Member removed',
        message: 'The member has been removed from the project.',
        color: 'orange',
      });
    },
    onError: (err) => showError(err, 'Failed to remove the member. They still have access.'),
  });

  const membersBusy = updateRoleMutation.isPending || removeMemberMutation.isPending;

  const handleRemoveMember = (member: ProjectMember) => {
    modals.openConfirmModal({
      title: 'Remove member',
      children: (
        <Stack gap="sm">
          <Text size="sm">
            Remove <strong>{member.displayName}</strong> ({member.email}) from this project?
          </Text>
          <Alert color="sunset" variant="light" icon={<IconAlertTriangle size={16} />}>
            They will lose all access to this project.
          </Alert>
        </Stack>
      ),
      labels: { confirm: 'Remove', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: () => removeMemberMutation.mutate(member.userId),
    });
  };

  const header = (
    <PageHeader
      icon={<IconSettings size={28} stroke={1.5} />}
      title="Project Settings"
      description={
        project && !canManage
          ? 'See project details and who works on this project.'
          : 'Manage project details, collaborators, and destructive actions.'
      }
    />
  );

  if (projectLoading) {
    return (
      <Stack gap="lg">
        {header}
        <Stack gap="sm">
          <Skeleton height={200} radius="md" />
          <Skeleton height={160} radius="md" />
        </Stack>
      </Stack>
    );
  }

  if (!project) {
    return (
      <Stack gap="lg">
        {header}
        <LoadErrorAlert
          error={projectError}
          fallback="Failed to load this project."
          onRetry={() => refetchProject()}
          retrying={projectFetching}
        />
      </Stack>
    );
  }

  return (
    <Stack gap="lg">
      {header}

      {/* General Settings */}
      <Card withBorder radius="md" padding="md">
        <Stack gap="md">
          <Title order={4}>General</Title>
          <ProjectGeneralForm key={project.id} project={project} canManage={canManage} />
        </Stack>
      </Card>

      {/* Members */}
      <Card withBorder radius="md" padding="md">
        <Stack gap="md">
          <Group justify="space-between">
            <Title order={4}>Members</Title>
            {canManage && (
              <Button
                size="xs"
                variant="light"
                leftSection={<IconUserPlus size={14} />}
                onClick={() => setAddMemberOpen(true)}
              >
                Add Member
              </Button>
            )}
          </Group>

          {membersLoading ? (
            <SkeletonList height={44} />
          ) : membersError && !membersData ? (
            <LoadErrorAlert
              error={membersError}
              fallback="Failed to load members."
              onRetry={() => refetchMembers()}
              retrying={membersFetching}
            />
          ) : members.length === 0 ? (
            <Text c="dimmed" size="sm" ta="center" py="md">
              {canManage
                ? 'No members yet. Add someone to collaborate on this project.'
                : 'No members yet.'}
            </Text>
          ) : (
            <Table highlightOnHover>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>User</Table.Th>
                  <Table.Th>Email</Table.Th>
                  <Table.Th>Role</Table.Th>
                  {canManage && <Table.Th w={80}>Actions</Table.Th>}
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {members.map((member) => (
                  <Table.Tr key={member.userId}>
                    <Table.Td>
                      <Text size="sm" fw={500}>
                        {member.displayName}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm" c="dimmed">
                        {member.email}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      {!canManage || member.userId === user?.id ? (
                        <Badge color={projectRoleColor(member.role)} variant="light" size="sm">
                          {projectRoleLabel(member.role)}
                        </Badge>
                      ) : (
                        <Select
                          size="xs"
                          w={150}
                          data={PROJECT_ROLE_OPTIONS}
                          value={member.role}
                          allowDeselect={false}
                          disabled={membersBusy}
                          aria-label={`Role of ${member.displayName}`}
                          onChange={(value) => {
                            if (value && value !== member.role) {
                              updateRoleMutation.mutate({
                                userId: member.userId,
                                role: value as ProjectMember['role'],
                              });
                            }
                          }}
                        />
                      )}
                    </Table.Td>
                    {canManage && (
                      <Table.Td>
                        {member.userId !== user?.id && (
                          <ActionIcon
                            variant="subtle"
                            color="red"
                            size="sm"
                            disabled={membersBusy}
                            onClick={() => handleRemoveMember(member)}
                            title="Remove member"
                            aria-label={`Remove ${member.displayName}`}
                          >
                            <IconTrash size={14} />
                          </ActionIcon>
                        )}
                      </Table.Td>
                    )}
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
        </Stack>
      </Card>

      {/* Danger Zone */}
      {isInstanceAdmin && (
        <Card withBorder radius="md" padding="md" style={{ borderColor: 'var(--mantine-color-red-4)' }}>
          <Stack gap="md">
            <Title order={4} c="red">
              Danger Zone
            </Title>
            <Alert
              color="red"
              variant="light"
              icon={<IconAlertTriangle size={16} />}
            >
              Deleting a project hides it and all its words, configuration, rules, builders,
              and version history from everyone. It can&apos;t be restored from the app, and the
              data stays in the database, so this does not erase it.
            </Alert>
            <Button
              color="red"
              variant="outline"
              leftSection={<IconTrash size={16} />}
              onClick={() => setDeleteOpen(true)}
              style={{ alignSelf: 'flex-end' }}
            >
              Delete Project
            </Button>
          </Stack>
        </Card>
      )}

      {addMemberOpen && (
        <AddMemberModal projectId={project.id} onClose={() => setAddMemberOpen(false)} />
      )}
      {deleteOpen && (
        <DeleteProjectModal project={project} onClose={() => setDeleteOpen(false)} />
      )}
    </Stack>
  );
}
