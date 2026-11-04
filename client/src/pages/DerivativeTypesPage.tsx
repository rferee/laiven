import { useRef, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { notifications } from '@mantine/notifications';
import {
  Button,
  Group,
  Stack,
  Text,
  Badge,
  Card,
  TextInput,
  Textarea,
  Select,
  Switch,
  MultiSelect,
  Modal,
  ActionIcon,
  Alert,
  Table,
  Tooltip,
  Anchor,
} from '@mantine/core';
import { useForm } from '@mantine/form';
import { useDisclosure } from '@mantine/hooks';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  IconPlus,
  IconTrash,
  IconEdit,
  IconAlertCircle,
  IconGitBranch,
  IconLink,
} from '@tabler/icons-react';
import {
  getDerivativeTypes,
  createDerivativeType,
  updateDerivativeType,
  deleteDerivativeType,
  linkApplicabilityRule,
  unlinkApplicabilityRule,
  type DerivativeType,
  type CreateDerivativeTypeData,
  type UpdateDerivativeTypeData,
} from '@/api/derivative-types';
import { getBuilders } from '@/api/builders';
import { createAndLinkRule, type CreateRuleData, type Rule } from '@/api/rules';
import DeleteConfirmModal, { confirmAction } from '@/components/DeleteConfirmModal';
import LoadErrorAlert from '@/components/LoadErrorAlert';
import RulePickerModal from '@/components/RulePickerModal';
import PageHeader from '@/components/PageHeader';
import SkeletonList from '@/components/SkeletonList';
import EmptyStateCard from '@/components/EmptyStateCard';
import { useProjectRole } from '@/hooks/useProjectRole';
import { useRegenerationReport } from '@/hooks/useRegenerationReport';
import { getApiErrorMessage } from '@/utils/errors';
import { nfcCharacterCount } from '@/utils/validation';
import { queryKeys } from '@/utils/queryKeys';

/** These errors show in the form, so the app-wide notification stays out of it. */
const shownInForm = () => undefined;

const MAX_NAME_LENGTH = 255;
const MAX_IDENTIFIER_LENGTH = 300;
const RESERVED_IDENTIFIERS = new Set(['__proto__', 'constructor', 'prototype']);

/** The server's slug: letters, marks and digits of any script. */
function slugify(name: string): string {
  return name
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '');
}

function validateName(value: string): string | null {
  if (!value.trim()) return 'Name is required';
  return nfcCharacterCount(value.trim()) > MAX_NAME_LENGTH ? `Name must be at most ${MAX_NAME_LENGTH} characters` : null;
}

function validateIdentifier(value: string): string | null {
  const identifier = value.trim().normalize('NFC');
  if (!identifier) return 'Identifier is required';
  if (nfcCharacterCount(identifier) > MAX_IDENTIFIER_LENGTH) return `Identifier must be at most ${MAX_IDENTIFIER_LENGTH} characters`;
  if (!/^[\p{L}\p{M}\p{N}_-]+$/u.test(identifier)) return 'Identifier may only contain letters, digits, _ and -';
  return RESERVED_IDENTIFIERS.has(identifier) ? 'This identifier is reserved' : null;
}

interface FormValues {
  name: string;
  identifier: string;
  required: boolean;
  builderId: string | null;
  dependencies: string[];
}

interface RuleCreateFormValues {
  name: string;
  description: string;
}

function handleNameChange(value: string, form: ReturnType<typeof useForm<FormValues>>, isCreate: boolean) {
  // The identifier follows the name until someone edits it by hand.
  if (isCreate && form.values.identifier === slugify(form.values.name)) {
    form.setFieldValue('identifier', slugify(value));
  }
  form.setFieldValue('name', value);
}

interface DerivativeTypeFormProps {
  form: ReturnType<typeof useForm<FormValues>>;
  onSubmit: (values: FormValues) => void;
  isPending: boolean;
  errorMessage?: string;
  onCancel: () => void;
  submitLabel: string;
  isCreate: boolean;
  excludeId?: string;
  derivativeTypes: DerivativeType[];
  builderOptions: { value: string; label: string }[];
  /** Set when the builders couldn't be loaded, so none can be picked. */
  buildersError?: string;
  /** The builder saved on the type being edited. */
  savedBuilderId?: string | null;
}

function DerivativeTypeForm({
  form,
  onSubmit,
  isPending,
  errorMessage,
  onCancel,
  submitLabel,
  isCreate,
  excludeId,
  derivativeTypes,
  builderOptions,
  buildersError,
  savedBuilderId,
}: DerivativeTypeFormProps) {
  const dependencyOptions = derivativeTypes
    .filter((dt) => dt.id !== excludeId)
    .map((dt) => ({ value: dt.id, label: dt.name }));

  return (
    <form onSubmit={form.onSubmit(onSubmit)}>
      <Stack gap="md">
        <TextInput
          label="Name"
          placeholder="e.g. Past Tense, Plural, Diminutive"
          withAsterisk
          autoFocus
          value={form.values.name}
          onChange={(e) => handleNameChange(e.currentTarget.value, form, isCreate)}
          error={form.errors.name}
        />
        <TextInput
          label="Identifier"
          placeholder="machine_friendly_slug"
          withAsterisk={isCreate}
          disabled={!isCreate}
          description={
            isCreate
              ? "Letters, digits, _ and -. Used in rules and builders, and can't change later."
              : 'Fixed at creation: rules, builders and word data refer to it.'
          }
          {...form.getInputProps('identifier')}
        />
        <Switch
          label="Required"
          description="Warns when a word this applies to has no value for this derivative"
          checked={form.values.required}
          onChange={(e) => form.setFieldValue('required', e.currentTarget.checked)}
        />
        <Select
          label="Builder"
          description="The node graph that generates this derivative value"
          data={builderOptions}
          clearable
          searchable
          disabled={!!buildersError}
          {...form.getInputProps('builderId')}
          error={buildersError ?? form.errors.builderId}
        />
        {savedBuilderId && !form.values.builderId && (
          <Alert color="sunset" variant="light" icon={<IconAlertCircle size={16} />}>
            Without a builder this type is no longer generated. Generated values on words are emptied; values edited by
            hand stay.
          </Alert>
        )}
        <MultiSelect
          label="Dependencies"
          description="Other derivative types that must be computed before this one"
          data={dependencyOptions}
          searchable
          clearable
          {...form.getInputProps('dependencies')}
        />
        {errorMessage && (
          <Alert color="red" variant="light">
            {errorMessage}
          </Alert>
        )}
        <Group justify="flex-end" gap="sm">
          <Button variant="default" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" loading={isPending}>
            {submitLabel}
          </Button>
        </Group>
      </Stack>
    </form>
  );
}

export default function DerivativeTypesPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [createOpened, { open: openCreate, close: closeCreate }] = useDisclosure(false);
  const [editTarget, setEditTarget] = useState<DerivativeType | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DerivativeType | null>(null);
  const [pickerForDt, setPickerForDt] = useState<DerivativeType | null>(null);
  const [createRuleForDt, setCreateRuleForDt] = useState<DerivativeType | null>(null);
  const leftoverRule = useRef<Rule | null>(null);
  const { report: reportRegeneration } = useRegenerationReport(projectId);
  const { canAdminister } = useProjectRole(projectId);
  const ruleCreateForm = useForm<RuleCreateFormValues>({
    initialValues: { name: '', description: '' },
    validate: {
      name: (v) => (!v.trim() ? 'Name is required' : null),
    },
  });

  const { data: typesData, isLoading: typesLoading, error: typesError, refetch: refetchTypes, isRefetching: typesRefetching } = useQuery({
    queryKey: queryKeys.derivativeTypes(projectId),
    queryFn: () => getDerivativeTypes(projectId!),
    enabled: !!projectId,
  });

  const { data: buildersData, error: buildersError, refetch: refetchBuilders, isRefetching: buildersRefetching } = useQuery({
    queryKey: ['projects', projectId, 'builders'],
    queryFn: () => getBuilders(projectId!),
    enabled: !!projectId,
  });

  const derivativeTypes = typesData?.items ?? [];
  const builders = buildersData?.items ?? [];

  const builderOptions = [
    { value: '', label: 'None (no auto-generation)' },
    ...builders.map((b) => ({ value: b.id, label: b.name })),
  ];

  const buildersErrorMessage = buildersError ? "The builders could not be loaded, so this can't be changed." : undefined;

  // A saved builder that isn't on offer stays selectable, so saving other fields keeps it.
  const editBuilderOptions =
    editTarget?.builderId && !builders.some((b) => b.id === editTarget.builderId)
      ? [
          ...builderOptions,
          {
            value: editTarget.builderId,
            label: editTarget.builderName ?? 'Deleted builder (choose another or None)',
          },
        ]
      : builderOptions;

  const createForm = useForm<FormValues>({
    initialValues: {
      name: '',
      identifier: '',
      required: false,
      builderId: '',
      dependencies: [],
    },
    validate: {
      name: validateName,
      identifier: validateIdentifier,
    },
  });

  const editForm = useForm<FormValues>({
    initialValues: {
      name: '',
      identifier: '',
      required: false,
      builderId: '',
      dependencies: [],
    },
    validate: {
      name: validateName,
    },
  });

  const createMutation = useMutation({
    mutationFn: (payload: CreateDerivativeTypeData) =>
      createDerivativeType(projectId!, payload),
    onSuccess: (created) => {
      reportRegeneration(created.regeneration);
      queryClient.invalidateQueries({ queryKey: queryKeys.derivativeTypes(projectId) });
      closeCreate();
      createForm.reset();
    },
    onError: shownInForm,
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: UpdateDerivativeTypeData }) =>
      updateDerivativeType(projectId!, id, payload),
    onSuccess: (updated, { id }) => {
      reportRegeneration(updated.regeneration);
      queryClient.invalidateQueries({ queryKey: queryKeys.derivativeTypes(projectId) });
      // The dialog may have been closed and opened on another type in the meantime.
      setEditTarget((current) => (current?.id === id ? null : current));
    },
    onError: shownInForm,
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteDerivativeType(projectId!, id),
    onSuccess: (result) => {
      reportRegeneration(result.regeneration);
      queryClient.invalidateQueries({ queryKey: queryKeys.derivativeTypes(projectId) });
      setDeleteTarget(null);
    },
    onError: shownInForm,
  });

  const invalidateAll = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.derivativeTypes(projectId) });
    queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'rules'] });
  };

  const linkRuleMutation = useMutation({
    mutationFn: ({ dtId, ruleId }: { dtId: string; ruleId: string }) =>
      linkApplicabilityRule(projectId!, dtId, { ruleId }),
    onSuccess: (link) => {
      invalidateAll();
      reportRegeneration(link.regeneration);
    },
    // The picker stays open and shows it.
    onError: shownInForm,
  });

  const unlinkRuleMutation = useMutation({
    mutationFn: ({ dtId, linkId }: { dtId: string; linkId: string }) =>
      unlinkApplicabilityRule(projectId!, dtId, linkId),
    onSuccess: (result) => {
      invalidateAll();
      reportRegeneration(result.regeneration);
    },
    onError: (err) => {
      // The list may be out of date: the rule may already be gone.
      invalidateAll();
      notifications.show({
        title: 'Error',
        message: getApiErrorMessage(err, 'Failed to unlink the rule.'),
        color: 'red',
      });
    },
  });

  const createAndLinkMutation = useMutation({
    mutationFn: ({
      dtId,
      payload,
    }: {
      dtId: string;
      payload: CreateRuleData;
    }) =>
      createAndLinkRule(
        projectId!,
        payload,
        (ruleId) => linkApplicabilityRule(projectId!, dtId, { ruleId }),
        leftoverRule,
      ),
    onSuccess: (created) => {
      invalidateAll();
      setCreateRuleForDt(null);
      ruleCreateForm.reset();
      navigate(`/projects/${projectId}/rules/${created.id}/editor`);
    },
    onError: shownInForm,
  });

  const handleCreateAndLinkRule = (values: RuleCreateFormValues) => {
    if (!createRuleForDt) return;
    createAndLinkMutation.mutate({
      dtId: createRuleForDt.id,
      payload: {
        name: values.name.trim(),
        description: values.description.trim() || null,
        graph: { nodes: [], edges: [] },
      },
    });
  };

  const handleCreate = (values: FormValues) => {
    const payload: CreateDerivativeTypeData = {
      name: values.name.trim(),
      identifier: values.identifier.trim(),
      required: values.required,
      builderId: values.builderId || undefined,
      dependencies: values.dependencies.length > 0 ? values.dependencies : undefined,
    };
    createMutation.mutate(payload);
  };

  const handleEdit = (values: FormValues) => {
    if (!editTarget) return;
    const payload: UpdateDerivativeTypeData = {
      name: values.name.trim(),
      required: values.required,
      builderId: values.builderId || null,
      dependencies: values.dependencies,
    };
    updateMutation.mutate({ id: editTarget.id, payload });
  };

  const handleCloseCreate = () => {
    // Its result would land in whatever this dialog holds by then.
    if (createMutation.isPending) return;
    closeCreate();
    createForm.reset();
    createMutation.reset();
  };

  const handleCloseEdit = () => {
    setEditTarget(null);
    updateMutation.reset();
  };

  const handleCloseCreateRule = () => {
    setCreateRuleForDt(null);
    ruleCreateForm.reset();
    createAndLinkMutation.reset();
  };

  const handleOpenDelete = (dt: DerivativeType) => {
    deleteMutation.reset();
    setDeleteTarget(dt);
  };

  const handleUnlinkRule = (dt: DerivativeType, link: DerivativeType['applicabilityRules'][number]) => {
    const isLast = dt.applicabilityRules.length === 1;
    confirmAction({
      title: 'Unlink rule',
      message: `Unlink "${link.ruleName}" from ${dt.name}?${
        isLast ? ' It is the last rule, so this type will then apply to all words.' : ''
      } Derivatives are regenerated. The rule stays in the library.`,
      confirmLabel: 'Unlink',
      onConfirm: () => unlinkRuleMutation.mutate({ dtId: dt.id, linkId: link.id }),
    });
  };

  const handleOpenEdit = (dt: DerivativeType) => {
    setEditTarget(dt);
    editForm.setValues({
      name: dt.name,
      identifier: dt.identifier,
      required: dt.required,
      builderId: dt.builderId ?? null,
      dependencies: dt.dependencies.map((d) => d.derivativeTypeId),
    });
    editForm.clearErrors();
  };

  const deleteDependents = deleteTarget
    ? derivativeTypes
        .filter((dt) => dt.dependencies.some((dep) => dep.derivativeTypeId === deleteTarget.id))
        .map((dt) => ({ kind: 'derivative_type' as const, id: dt.id, name: dt.name }))
    : [];

  if (typesError) {
    return (
      <LoadErrorAlert
        error={typesError}
        fallback="Failed to load derivative types."
        onRetry={() => refetchTypes()}
        retrying={typesRefetching}
      />
    );
  }

  return (
    <Stack gap="lg">
      <PageHeader
        icon={<IconGitBranch size={28} stroke={1.5} />}
        title="Derivative Types"
        description="Derived word forms (e.g. past tense, plural) that are auto-generated by builders."
        actions={
          canAdminister && (
            <Button size="sm" leftSection={<IconPlus size={16} />} onClick={openCreate}>
              Add Derivative Type
            </Button>
          )
        }
      />
      {buildersError && canAdminister && (
        <LoadErrorAlert
          error={buildersError}
          fallback="Failed to load builders, so a type's builder can't be changed for now."
          onRetry={() => refetchBuilders()}
          retrying={buildersRefetching}
        />
      )}

      {typesLoading ? (
        <SkeletonList height={52} />
      ) : derivativeTypes.length === 0 ? (
        <EmptyStateCard
          icon={<IconGitBranch size={48} stroke={1} color="var(--mantine-color-dimmed)" />}
          title="No derivative types defined yet"
          description="Derivative types define derived word forms (e.g. past tense, plural, diminutive) that are auto-generated by builders."
          action={
            canAdminister
              ? {
                  label: 'Create your first derivative type',
                  icon: <IconPlus size={16} />,
                  onClick: openCreate,
                }
              : undefined
          }
        />
      ) : (
        <Card withBorder radius="md" p={0}>
          <Table highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Name</Table.Th>
                <Table.Th>Identifier</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th>Builder</Table.Th>
                <Table.Th>Dependencies</Table.Th>
                <Table.Th>Applicability Rules</Table.Th>
                {canAdminister && (
                  <Table.Th w={100} ta="right">
                    Actions
                  </Table.Th>
                )}
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {derivativeTypes.map((dt) => {
                const applicabilityRules = dt.applicabilityRules ?? [];
                const anyRuleEnabled = applicabilityRules.some((link) => link.ruleEnabled);

                return (
                  <Table.Tr key={dt.id}>
                    <Table.Td>
                      <Text fw={500} size="sm">
                        {dt.name}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm" c="dimmed" ff="monospace">
                        {dt.identifier}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      {dt.required ? (
                        <Badge size="sm" variant="dot" color="red">
                          Required
                        </Badge>
                      ) : (
                        <Badge size="sm" variant="dot" color="gray">
                          Optional
                        </Badge>
                      )}
                    </Table.Td>
                    <Table.Td>
                      {dt.builderId && dt.builderName ? (
                        <Anchor
                          size="sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            navigate(
                              `/projects/${projectId}/builders/${dt.builderId}/editor`,
                            );
                          }}
                        >
                          <Group gap={4} wrap="nowrap">
                            <IconLink size={12} />
                            {dt.builderName}
                          </Group>
                        </Anchor>
                      ) : dt.builderId ? (
                        <Tooltip label="Its builder no longer exists. Edit this type to pick another or None." withArrow>
                          <Badge size="sm" variant="light" color="red">
                            Builder deleted
                          </Badge>
                        </Tooltip>
                      ) : (
                        <Text size="sm" c="dimmed">
                          --
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td>
                      {dt.dependencies.length > 0 ? (
                        <Group gap={4}>
                          {dt.dependencies.map((dep) => (
                            <Badge key={dep.derivativeTypeId} size="xs" variant="light" color="atlantis">
                              {dep.derivativeTypeName}
                            </Badge>
                          ))}
                        </Group>
                      ) : (
                        <Text size="sm" c="dimmed">
                          --
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td>
                      <Stack gap={4} align="flex-start">
                        {applicabilityRules.map((link) => (
                          <Group key={link.id} gap={4} wrap="nowrap">
                            <Badge
                              size="sm"
                              variant="light"
                              color={link.ruleEnabled ? 'atlantis' : 'gray'}
                              style={{ cursor: 'pointer', maxWidth: 180 }}
                              onClick={(e) => {
                                e.stopPropagation();
                                navigate(
                                  `/projects/${projectId}/rules/${link.ruleId}/editor`,
                                );
                              }}
                              title={`Open "${link.ruleName}" in editor`}
                            >
                              {link.ruleName}
                            </Badge>
                            {!link.ruleEnabled && (
                              <Tooltip label="It isn't evaluated until it is enabled" withArrow>
                                <Badge size="xs" variant="light" color="gray">
                                  Disabled
                                </Badge>
                              </Tooltip>
                            )}
                            {canAdminister && (
                              <Tooltip label="Unlink rule" withArrow>
                                <ActionIcon
                                  size="xs"
                                  variant="subtle"
                                  color="gray"
                                  aria-label={`Unlink ${link.ruleName}`}
                                  disabled={unlinkRuleMutation.isPending}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleUnlinkRule(dt, link);
                                  }}
                                >
                                  <IconTrash size={12} />
                                </ActionIcon>
                              </Tooltip>
                            )}
                          </Group>
                        ))}
                        {!anyRuleEnabled && (
                          <Text size="xs" c="dimmed">
                            Applies to all
                          </Text>
                        )}
                        {canAdminister && (
                          <Button
                            variant="subtle"
                            size="compact-xs"
                            color="atlantis"
                            leftSection={<IconPlus size={12} />}
                            loading={linkRuleMutation.isPending && linkRuleMutation.variables?.dtId === dt.id}
                            onClick={(e) => {
                              e.stopPropagation();
                              setPickerForDt(dt);
                            }}
                          >
                            Add rule
                          </Button>
                        )}
                      </Stack>
                    </Table.Td>
                    {canAdminister && (
                      <Table.Td>
                        <Group gap={4} justify="flex-end">
                          <Tooltip label="Edit">
                            <ActionIcon
                              variant="subtle"
                              size="sm"
                              color="blue"
                              onClick={() => handleOpenEdit(dt)}
                            >
                              <IconEdit size={14} />
                            </ActionIcon>
                          </Tooltip>
                          <Tooltip label="Delete">
                            <ActionIcon
                              variant="subtle"
                              size="sm"
                              color="red"
                              onClick={() => handleOpenDelete(dt)}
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

      {/* Create Modal */}
      <Modal
        opened={createOpened}
        onClose={handleCloseCreate}
        title="Add Derivative Type"
        size="lg"
        closeOnClickOutside={false}
      >
        <DerivativeTypeForm
          form={createForm}
          onSubmit={handleCreate}
          isPending={createMutation.isPending}
          errorMessage={
            createMutation.isError
              ? getApiErrorMessage(createMutation.error, 'Failed to create the derivative type.')
              : undefined
          }
          onCancel={handleCloseCreate}
          submitLabel="Create Derivative Type"
          isCreate={true}
          derivativeTypes={derivativeTypes}
          builderOptions={builderOptions}
          buildersError={buildersErrorMessage}
        />
      </Modal>

      {/* Edit Modal */}
      <Modal
        opened={!!editTarget}
        onClose={handleCloseEdit}
        title="Edit Derivative Type"
        size="lg"
        closeOnClickOutside={false}
      >
        <DerivativeTypeForm
          form={editForm}
          onSubmit={handleEdit}
          isPending={updateMutation.isPending}
          errorMessage={
            updateMutation.isError
              ? getApiErrorMessage(updateMutation.error, 'Failed to save the derivative type.')
              : undefined
          }
          onCancel={handleCloseEdit}
          submitLabel="Save Changes"
          isCreate={false}
          excludeId={editTarget?.id}
          derivativeTypes={derivativeTypes}
          builderOptions={editBuilderOptions}
          buildersError={buildersErrorMessage}
          savedBuilderId={editTarget?.builderId}
        />
      </Modal>

      <DeleteConfirmModal
        target={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        entityLabel="Derivative Type"
        projectId={projectId!}
        warning="Words will no longer show values of this type. Deleting is refused while another derivative type, a rule or a builder reads it."
        references={deleteDependents}
        mutation={deleteMutation}
        onConfirm={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)}
      />

      {/* Applicability rule picker */}
      <RulePickerModal
        opened={!!pickerForDt}
        onClose={() => setPickerForDt(null)}
        onPick={(ruleId) =>
          pickerForDt ? linkRuleMutation.mutateAsync({ dtId: pickerForDt.id, ruleId }) : undefined
        }
        onCreateNew={() => {
          const dt = pickerForDt;
          setPickerForDt(null);
          if (dt) {
            handleCloseCreateRule();
            setCreateRuleForDt(dt);
          }
        }}
        excludeRuleIds={pickerForDt?.applicabilityRules.map((l) => l.ruleId) ?? []}
        title={pickerForDt ? `Add applicability rule - ${pickerForDt.name}` : 'Add rule'}
      />

      {/* Inline create-and-link rule modal */}
      <Modal
        opened={!!createRuleForDt}
        onClose={handleCloseCreateRule}
        title={createRuleForDt ? `Create rule for ${createRuleForDt.name}` : 'Create rule'}
        size="md"
        closeOnClickOutside={false}
      >
        <form onSubmit={ruleCreateForm.onSubmit(handleCreateAndLinkRule)}>
          <Stack gap="md">
            <TextInput
              label="Name"
              placeholder="e.g. Noun Check"
              withAsterisk
              autoFocus
              {...ruleCreateForm.getInputProps('name')}
            />
            <Textarea
              label="Description"
              placeholder="Optional description"
              autosize
              minRows={2}
              {...ruleCreateForm.getInputProps('description')}
            />
            <Text size="xs" c="dimmed">
              The new rule will be added to the library and linked here as an
              applicability rule.
            </Text>
            {createAndLinkMutation.isError && (
              <Alert color="red" variant="light">
                {getApiErrorMessage(createAndLinkMutation.error, 'Failed to create the rule.')}
              </Alert>
            )}
            <Group justify="flex-end" gap="sm">
              <Button variant="default" onClick={handleCloseCreateRule}>
                Cancel
              </Button>
              <Button type="submit" loading={createAndLinkMutation.isPending}>
                Create & open editor
              </Button>
            </Group>
          </Stack>
        </form>
      </Modal>
    </Stack>
  );
}
