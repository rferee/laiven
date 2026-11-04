import { useMemo, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import {
  Button,
  Group,
  Stack,
  Text,
  Badge,
  Card,
  TextInput,
  Switch,
  ActionIcon,
  Table,
  Tooltip,
  Box,
  List,
  Checkbox,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useDisclosure } from '@mantine/hooks';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  IconPlus,
  IconTrash,
  IconRuler,
  IconSearch,
  IconCheck,
  IconX,
} from '@tabler/icons-react';
import {
  getRules,
  createRule,
  updateRule,
  deleteRule,
  type Rule,
  type CreateRuleData,
} from '@/api/rules';
import PageHeader from '@/components/PageHeader';
import SkeletonList from '@/components/SkeletonList';
import EmptyStateCard from '@/components/EmptyStateCard';
import LoadErrorAlert from '@/components/LoadErrorAlert';
import DeleteConfirmModal from '@/components/DeleteConfirmModal';
import BulkSelectionToolbar from '@/components/BulkSelectionToolbar';
import { CreateRuleModal } from '@/components/RuleLinkModals';
import { useProjectRole } from '@/hooks/useProjectRole';
import { useRegenerationReport } from '@/hooks/useRegenerationReport';
import { getApiErrorMessage } from '@/utils/errors';
import { queryKeys } from '@/utils/queryKeys';

export default function RulesLibraryPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { canAdminister } = useProjectRole(projectId);
  const { report: reportRegeneration } = useRegenerationReport(projectId);
  const [createOpened, { open: openCreate, close: closeCreate }] = useDisclosure(false);
  const [deleteTarget, setDeleteTarget] = useState<Rule | null>(null);
  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const { data: rulesData, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['projects', projectId, 'rules'],
    queryFn: () => getRules(projectId!),
    enabled: !!projectId,
  });

  const rules = useMemo(() => rulesData?.items ?? [], [rulesData]);

  const filteredRules = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return rules;
    return rules.filter((r) => {
      const name = r.name.toLowerCase();
      const desc = (r.description ?? '').toLowerCase();
      return name.includes(needle) || desc.includes(needle);
    });
  }, [rules, search]);

  const invalidateRuleUsers = () => {
    queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'rules'] });
    queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'word-rules'] });
    queryClient.invalidateQueries({ queryKey: queryKeys.derivativeTypes(projectId) });
  };

  const createMutation = useMutation({
    mutationFn: (payload: CreateRuleData) => createRule(projectId!, payload),
    onSuccess: (newRule) => {
      queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'rules'] });
      closeCreate();
      navigate(`/projects/${projectId}/rules/${newRule.id}/editor`);
    },
    onError: () => {},
  });

  const toggleMutation = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      updateRule(projectId!, id, { enabled }),
    onSuccess: (updated) => reportRegeneration(updated.regeneration),
    onError: (err) => {
      notifications.show({
        title: 'Not changed',
        message: getApiErrorMessage(err, 'The rule could not be changed.'),
        color: 'red',
      });
    },
    onSettled: invalidateRuleUsers,
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteRule(projectId!, id),
    onSuccess: (result, id) => {
      invalidateRuleUsers();
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      setDeleteTarget(null);
      reportRegeneration(result.regeneration);
    },
    onError: () => {},
  });

  // One at a time: each save takes the project's config lock and may regenerate, and a
  // failure on one rule must not hide what happened to the others.
  const bulkToggleMutation = useMutation({
    mutationFn: async ({ targets, enabled }: { targets: Rule[]; enabled: boolean }) => {
      const failures: Array<{ rule: Rule; message: string }> = [];
      let regeneration: Rule['regeneration'];
      for (const rule of targets) {
        try {
          const updated = await updateRule(projectId!, rule.id, { enabled });
          regeneration = updated.regeneration ?? regeneration;
        } catch (err) {
          failures.push({ rule, message: getApiErrorMessage(err, 'Failed to save.') });
        }
      }
      return { failures, regeneration, total: targets.length };
    },
    onSuccess: ({ failures, regeneration, total }) => {
      // The ones that failed stay selected, ready to retry.
      setSelectedIds(new Set(failures.map(({ rule }) => rule.id)));
      reportRegeneration(regeneration);
      if (failures.length > 0) {
        notifications.show({
          title: `${total - failures.length} of ${total} rules changed`,
          color: 'red',
          autoClose: false,
          message: (
            <List size="sm">
              {failures.map(({ rule, message }) => (
                <List.Item key={rule.id}>
                  {rule.name}: {message}
                </List.Item>
              ))}
            </List>
          ),
        });
      }
    },
    onSettled: invalidateRuleUsers,
  });

  const toggleSelectOne = (id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const allFilteredSelected =
    filteredRules.length > 0 && filteredRules.every((r) => selectedIds.has(r.id));
  const someFilteredSelected =
    filteredRules.some((r) => selectedIds.has(r.id)) && !allFilteredSelected;

  const toggleSelectAll = (checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) {
        for (const r of filteredRules) next.add(r.id);
      } else {
        for (const r of filteredRules) next.delete(r.id);
      }
      return next;
    });
  };

  // Only rules that still exist count, and any the search hides are named as such.
  const selectedRules = rules.filter((r) => selectedIds.has(r.id));
  const selectedCount = selectedRules.length;
  const hiddenSelectedCount = selectedRules.filter((r) => !filteredRules.includes(r)).length;

  const closeDelete = () => {
    setDeleteTarget(null);
    deleteMutation.reset();
  };

  const closeCreateModal = () => {
    closeCreate();
    createMutation.reset();
  };

  if (error && !rulesData) {
    return (
      <LoadErrorAlert
        error={error}
        fallback="The rules could not be loaded."
        onRetry={() => void refetch()}
        retrying={isFetching}
      />
    );
  }

  const deleteUsage = deleteTarget?.usage;
  const deleteHasUsage =
    !!deleteUsage?.asWordRule || (deleteUsage?.derivativeTypes?.length ?? 0) > 0;

  return (
    <Stack gap="lg">
      <PageHeader
        icon={<IconRuler size={28} stroke={1.5} />}
        title="Rules Library"
        description="Reusable validation rules used by words and derivative types."
        actions={
          canAdminister && (
            <Button size="sm" leftSection={<IconPlus size={16} />} onClick={openCreate}>
              New Rule
            </Button>
          )
        }
      />

      <TextInput
        placeholder="Search rules"
        leftSection={<IconSearch size={16} />}
        value={search}
        onChange={(e) => setSearch(e.currentTarget.value)}
      />

      <BulkSelectionToolbar
        count={canAdminister ? selectedCount : 0}
        noun="rule"
        note={hiddenSelectedCount > 0 ? `(${hiddenSelectedCount} hidden by the search)` : undefined}
        onClear={() => setSelectedIds(new Set())}
        clearDisabled={bulkToggleMutation.isPending}
        actions={[
          {
            label: `Enable ${selectedCount}`,
            color: 'green',
            icon: <IconCheck size={14} />,
            loading: bulkToggleMutation.isPending,
            onClick: () => bulkToggleMutation.mutate({ targets: selectedRules, enabled: true }),
          },
          {
            label: `Disable ${selectedCount}`,
            color: 'orange',
            icon: <IconX size={14} />,
            loading: bulkToggleMutation.isPending,
            onClick: () => bulkToggleMutation.mutate({ targets: selectedRules, enabled: false }),
          },
        ]}
      />

      {isLoading ? (
        <SkeletonList height={56} />
      ) : rules.length === 0 ? (
        <EmptyStateCard
          icon={<IconRuler size={48} stroke={1} color="var(--mantine-color-dimmed)" />}
          title="The rules library is empty"
          description="Rules are reusable node graphs that validate attribute values. Once created, link them to words or to derivative types as applicability rules."
          action={
            canAdminister
              ? { label: 'Create your first rule', icon: <IconPlus size={16} />, onClick: openCreate }
              : undefined
          }
        />
      ) : filteredRules.length === 0 ? (
        <Card withBorder radius="md" padding="md">
          <Text c="dimmed" size="sm" ta="center" py="md">
            No rules match your search.
          </Text>
        </Card>
      ) : (
        <Card withBorder radius="md" p={0}>
          <Table highlightOnHover verticalSpacing="sm">
            <Table.Thead>
              <Table.Tr>
                {canAdminister && (
                  <Table.Th w={40}>
                    <Checkbox
                      aria-label="Select all rules"
                      checked={allFilteredSelected}
                      indeterminate={someFilteredSelected}
                      onChange={(e) => toggleSelectAll(e.currentTarget.checked)}
                    />
                  </Table.Th>
                )}
                <Table.Th>Name</Table.Th>
                <Table.Th>Description</Table.Th>
                <Table.Th>Usage</Table.Th>
                <Table.Th w={110}>Enabled</Table.Th>
                {canAdminister && <Table.Th w={110} ta="right">Actions</Table.Th>}
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {filteredRules.map((rule) => {
                const asWord = rule.usage?.asWordRule ?? null;
                const derivatives = rule.usage?.derivativeTypes ?? [];
                const isSelected = selectedIds.has(rule.id);
                return (
                  <Table.Tr
                    key={rule.id}
                    bg={isSelected ? 'var(--mantine-color-blue-light)' : undefined}
                    style={{ cursor: 'pointer' }}
                    onClick={() => navigate(`/projects/${projectId}/rules/${rule.id}/editor`)}
                  >
                    {canAdminister && (
                      <Table.Td onClick={(e) => e.stopPropagation()}>
                        <Checkbox
                          aria-label={`Select ${rule.name}`}
                          checked={isSelected}
                          onChange={(e) =>
                            toggleSelectOne(rule.id, e.currentTarget.checked)
                          }
                        />
                      </Table.Td>
                    )}
                    <Table.Td>
                      <Text fw={500} size="sm">
                        {rule.name}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm" c="dimmed" truncate maw={320}>
                        {rule.description || '--'}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Group gap={4}>
                        {asWord && (
                          <Tooltip label="Linked as a word rule">
                            <Badge size="xs" variant="light" color="blue">
                              Word - {asWord.required ? 'required' : 'optional'}
                            </Badge>
                          </Tooltip>
                        )}
                        {derivatives.map((dt) => (
                          <Tooltip key={dt.id} label={`Applicability rule for ${dt.name}`}>
                            <Badge size="xs" variant="light" color="atlantis">
                              {dt.name}
                            </Badge>
                          </Tooltip>
                        ))}
                        {!asWord && derivatives.length === 0 && (
                          <Text size="xs" c="dimmed">
                            Unused
                          </Text>
                        )}
                      </Group>
                    </Table.Td>
                    <Table.Td onClick={(e) => e.stopPropagation()}>
                      <Tooltip label={rule.enabled ? 'Enabled - click to disable' : 'Disabled - click to enable'}>
                        <Box>
                          <Switch
                            size="sm"
                            checked={rule.enabled}
                            disabled={!canAdminister}
                            onChange={(e) =>
                              toggleMutation.mutate({
                                id: rule.id,
                                enabled: e.currentTarget.checked,
                              })
                            }
                          />
                        </Box>
                      </Tooltip>
                    </Table.Td>
                    {canAdminister && (
                      <Table.Td onClick={(e) => e.stopPropagation()}>
                        <Group gap={4} justify="flex-end">
                          <Tooltip label="Delete">
                            <ActionIcon
                              variant="subtle"
                              size="sm"
                              color="red"
                              aria-label={`Delete ${rule.name}`}
                              onClick={() => setDeleteTarget(rule)}
                            >
                              <IconTrash size={14} />
                            </ActionIcon>
                          </Tooltip>
                        </Group>
                      </Table.Td>
                    )}
                  </Table.Tr>
                );
              })}
            </Table.Tbody>
          </Table>
        </Card>
      )}

      <CreateRuleModal
        opened={createOpened}
        onClose={closeCreateModal}
        onSubmit={(values) => createMutation.mutate({ ...values, graph: { nodes: [], edges: [] } })}
        title="Create rule"
        hint="After creating, you will be taken to the node graph editor to define the validation logic. You can link this rule to words or derivative types from their respective pages."
        loading={createMutation.isPending}
        error={createMutation.error}
      />

      <DeleteConfirmModal
        target={deleteTarget}
        onClose={closeDelete}
        entityLabel="Rule"
        projectId={projectId!}
        mutation={deleteMutation}
        onConfirm={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)}
        warning={
          deleteHasUsage && deleteUsage ? (
            <Stack gap={6}>
              <Text size="sm">This can't be undone, and it unlinks the rule from:</Text>
              <List size="sm">
                {deleteUsage.asWordRule && (
                  <List.Item>Word rules (it stops validating this project's words)</List.Item>
                )}
                {deleteUsage.derivativeTypes.map((dt) => (
                  <List.Item key={dt.id}>
                    Derivative type <b>{dt.name}</b> applicability
                  </List.Item>
                ))}
              </List>
            </Stack>
          ) : (
            "This can't be undone. The rule isn't linked anywhere."
          )
        }
      />
    </Stack>
  );
}
