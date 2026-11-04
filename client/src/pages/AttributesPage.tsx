import { useState } from 'react';
import { useParams } from 'react-router-dom';
import {
  Button,
  Group,
  Stack,
  Text,
  Badge,
  TextInput,
  Textarea,
  Select,
  Switch,
  Alert,
  Modal,
  TagsInput,
  SegmentedControl,
  Input,
} from '@mantine/core';
import { useForm, type UseFormReturnType } from '@mantine/form';
import { useDisclosure } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  IconPlus,
  IconAlertCircle,
  IconListDetails,
} from '@tabler/icons-react';
import DeleteConfirmModal, { confirmDiscardChanges } from '@/components/DeleteConfirmModal';
import LoadErrorAlert from '@/components/LoadErrorAlert';
import SortableList from '@/components/SortableList';
import PageHeader from '@/components/PageHeader';
import SkeletonList from '@/components/SkeletonList';
import EmptyStateCard from '@/components/EmptyStateCard';
import ExpandableCrudRow from '@/components/ExpandableCrudRow';
import { useProjectRole } from '@/hooks/useProjectRole';
import { getApiErrorMessage } from '@/utils/errors';
import { nfcCharacterCount } from '@/utils/validation';
import {
  getAttributes,
  createAttribute,
  updateAttribute,
  reorderAttributes,
  deleteAttribute,
  type Attribute,
  type CreateAttributeData,
  type UpdateAttributeData,
  type UniqueMode,
} from '@/api/attributes';
import { queryKeys } from '@/utils/queryKeys';

/** These errors show in the form, so the app-wide notification stays out of it. */
const shownInForm = () => undefined;

const MAX_NAME_LENGTH = 255;
const MAX_OPTION_LENGTH = 1500;

const ATTRIBUTE_TYPES: { value: Attribute['type']; label: string }[] = [
  { value: 'string', label: 'String' },
  { value: 'one-of', label: 'One-of' },
  { value: 'integer', label: 'Integer' },
  { value: 'boolean', label: 'Boolean' },
  { value: 'single-relation', label: 'Single Relation' },
  { value: 'multiple-relation', label: 'Multiple Relation' },
];

const TYPE_COLORS: Record<string, string> = {
  string: 'blue',
  'one-of': 'violet',
  integer: 'teal',
  boolean: 'orange',
  'single-relation': 'cyan',
  'multiple-relation': 'indigo',
};

const UNIQUE_MODE_OPTIONS: { value: UniqueMode; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'case_sensitive', label: 'Case Sensitive' },
  { value: 'case_insensitive', label: 'Case Insensitive' },
];

function AttributeTypeLabel(type: string): string {
  return ATTRIBUTE_TYPES.find((t) => t.value === type)?.label ?? type;
}

interface AttributeFormValues {
  name: string;
  type: Attribute['type'];
  required: boolean;
  description: string;
  options: string[];
  uniqueMode: UniqueMode;
  /** A one-of saved without options, as older ones may be: other edits still go through. */
  storedWithoutOptions: boolean;
}

function useAttributeForm() {
  return useForm<AttributeFormValues>({
    initialValues: {
      name: '',
      type: 'string',
      required: false,
      description: '',
      options: [],
      uniqueMode: 'off',
      storedWithoutOptions: false,
    },
    validate: {
      name: (v) => {
        if (!v.trim()) return 'Name is required';
        return nfcCharacterCount(v.trim()) > MAX_NAME_LENGTH ? `Name must be at most ${MAX_NAME_LENGTH} characters` : null;
      },
      options: (v, values) => {
        if (values.type !== 'one-of') return null;
        if (v.length === 0) return values.storedWithoutOptions ? null : 'Add at least one option';
        return v.some((option) => nfcCharacterCount(option.trim()) > MAX_OPTION_LENGTH)
          ? `An option must be at most ${MAX_OPTION_LENGTH} characters`
          : null;
      },
    },
  });
}

interface AttributeFormProps {
  form: UseFormReturnType<AttributeFormValues>;
  onSubmit: (values: AttributeFormValues) => void;
  isPending: boolean;
  errorMessage?: string;
  onCancel: () => void;
  submitLabel: string;
  /** The attribute being edited. Absent when creating one. */
  attribute?: Attribute;
  /** Shows the values for someone who can't change them. */
  readOnly?: boolean;
}

function AttributeForm({
  form,
  onSubmit,
  isPending,
  errorMessage,
  onCancel,
  submitLabel,
  attribute,
  readOnly = false,
}: AttributeFormProps) {
  const buttonSize = attribute ? 'xs' : 'sm';

  return (
    <form onSubmit={form.onSubmit(onSubmit)}>
      <fieldset disabled={readOnly} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <Stack gap="sm">
          <Group grow align="flex-start">
            <TextInput
              label="Name"
              placeholder="e.g. Word Type, Pronunciation"
              withAsterisk
              autoFocus={!attribute}
              {...form.getInputProps('name')}
            />
            <Select
              label="Type"
              data={ATTRIBUTE_TYPES}
              withAsterisk
              allowDeselect={false}
              {...form.getInputProps('type')}
            />
            <Switch
              label="Required"
              mt={28}
              checked={form.values.required}
              onChange={(e) => form.setFieldValue('required', e.currentTarget.checked)}
              style={{ flexGrow: 0, flexShrink: 0 }}
            />
          </Group>
          {attribute ? (
            <>
              <TextInput
                label="Identifier"
                value={attribute.identifier}
                disabled
                description="Fixed at creation: rules, builders and word data refer to it. Renaming only changes the display name."
              />
              {form.values.type !== attribute.type && (
                <Alert color="sunset" variant="light" icon={<IconAlertCircle size={16} />}>
                  The type can only change while no word has a value for this attribute. Values are not converted.
                </Alert>
              )}
            </>
          ) : (
            <Text size="xs" c="dimmed">
              The identifier is generated from the name and can't change later.
            </Text>
          )}
          <Input.Wrapper
            label="Unique"
            description="If set, only one word in this project can have this attribute value."
          >
            <SegmentedControl
              fullWidth
              mt={4}
              data={UNIQUE_MODE_OPTIONS}
              value={form.values.uniqueMode}
              onChange={(val) => form.setFieldValue('uniqueMode', val as UniqueMode)}
            />
          </Input.Wrapper>
          <Textarea
            label="Description"
            placeholder="Optional description of this attribute"
            autosize
            minRows={2}
            {...form.getInputProps('description')}
          />
          {form.values.type === 'one-of' && (
            <TagsInput
              label="Options"
              placeholder="Type an option and press Enter"
              description="Define the allowed values for this attribute"
              withAsterisk
              {...form.getInputProps('options')}
            />
          )}
          {errorMessage && (
            <Alert color="red" variant="light">
              {errorMessage}
            </Alert>
          )}
          {!readOnly && (
            <Group justify="flex-end" gap="sm">
              <Button variant="default" size={buttonSize} onClick={onCancel} disabled={isPending}>
                Cancel
              </Button>
              <Button type="submit" size={buttonSize} loading={isPending}>
                {submitLabel}
              </Button>
            </Group>
          )}
        </Stack>
      </fieldset>
    </form>
  );
}

export default function AttributesPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();
  const [createOpened, { open: openCreate, close: closeCreate }] = useDisclosure(false);
  const [deleteTarget, setDeleteTarget] = useState<Attribute | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const { canAdminister } = useProjectRole(projectId);

  const queryKey = queryKeys.attributes(projectId);

  const { data, isLoading, error, refetch, isRefetching } = useQuery({
    queryKey,
    queryFn: () => getAttributes(projectId!),
    enabled: !!projectId,
  });

  const attributes = data?.items ?? [];

  const createForm = useAttributeForm();
  const editForm = useAttributeForm();

  const createMutation = useMutation({
    mutationFn: (payload: CreateAttributeData) => createAttribute(projectId!, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey });
      closeCreate();
      createForm.reset();
    },
    onError: shownInForm,
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: UpdateAttributeData }) =>
      updateAttribute(projectId!, id, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey });
      setExpandedId(null);
    },
    onError: shownInForm,
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteAttribute(projectId!, id),
    onSuccess: (_result, id) => {
      setExpandedId((current) => (current === id ? null : current));
      queryClient.invalidateQueries({ queryKey });
      setDeleteTarget(null);
    },
    onError: shownInForm,
  });

  // The whole order is one request, so a failure leaves the saved order as it was.
  // Dragging is off while it runs, so two orders can't overlap.
  const reorderMutation = useMutation({
    mutationFn: (attributeIds: string[]) => reorderAttributes(projectId!, attributeIds),
    onMutate: async (attributeIds) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<{ items: Attribute[] }>(queryKey);
      if (previous) {
        const byId = new Map(previous.items.map((attr) => [attr.id, attr]));
        queryClient.setQueryData(queryKey, {
          items: attributeIds.flatMap((id, index) => {
            const attr = byId.get(id);
            return attr ? [{ ...attr, displayOrder: index }] : [];
          }),
        });
      }
      return { previous };
    },
    onError: (err, _attributeIds, context) => {
      if (context?.previous) queryClient.setQueryData(queryKey, context.previous);
      notifications.show({
        title: 'Order not saved',
        message: getApiErrorMessage(err, 'Failed to save the new order.'),
        color: 'red',
      });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey });
    },
  });

  const handleCreate = (values: AttributeFormValues) => {
    createMutation.mutate({
      name: values.name.trim(),
      type: values.type,
      required: values.required,
      description: values.description.trim() || undefined,
      options: values.type === 'one-of' ? values.options : undefined,
      uniqueMode: values.uniqueMode,
    });
  };

  const handleEdit = (id: string, values: AttributeFormValues) => {
    updateMutation.mutate({
      id,
      payload: {
        name: values.name.trim(),
        type: values.type,
        required: values.required,
        description: values.description.trim() || null,
        // A one-of saved without options stays that way until someone gives it some. The
        // server keeps what it has when none are sent, and refuses an empty list.
        options: values.type === 'one-of' && values.options.length > 0 ? values.options : undefined,
        uniqueMode: values.uniqueMode,
      },
    });
  };

  const handleCloseCreate = () => {
    // Its result would land in whatever this dialog holds by then.
    if (createMutation.isPending) return;
    closeCreate();
    createForm.reset();
    createMutation.reset();
  };

  const toggleExpanded = (attr: Attribute) => {
    updateMutation.reset();
    if (expandedId === attr.id) {
      setExpandedId(null);
      return;
    }
    const values: AttributeFormValues = {
      name: attr.name,
      type: attr.type,
      required: attr.required,
      description: attr.description ?? '',
      options: attr.options ?? [],
      uniqueMode: attr.uniqueMode ?? 'off',
      storedWithoutOptions: attr.type === 'one-of' && !attr.options?.length,
    };
    setExpandedId(attr.id);
    editForm.setValues(values);
    editForm.resetDirty(values);
    editForm.clearErrors();
  };

  const handleHeaderClick = (attr: Attribute) => {
    // The open row waits for its save, so the outcome lands in the form it came from.
    if (updateMutation.isPending) return;
    if (expandedId && editForm.isDirty()) {
      confirmDiscardChanges(() => toggleExpanded(attr));
    } else {
      toggleExpanded(attr);
    }
  };

  const handleOpenDelete = (attr: Attribute) => {
    deleteMutation.reset();
    setDeleteTarget(attr);
  };

  if (error) {
    return (
      <LoadErrorAlert
        error={error}
        fallback="Failed to load attributes."
        onRetry={() => refetch()}
        retrying={isRefetching}
      />
    );
  }

  return (
    <Stack gap="lg">
      <PageHeader
        icon={<IconListDetails size={28} stroke={1.5} />}
        title="Attributes"
        description="Define the fields that each word in your language will have."
        actions={
          canAdminister && (
            <Button size="sm" leftSection={<IconPlus size={16} />} onClick={openCreate}>
              Add Attribute
            </Button>
          )
        }
      />

      {isLoading ? (
        <SkeletonList height={72} />
      ) : attributes.length === 0 ? (
        <EmptyStateCard
          icon={<IconListDetails size={48} stroke={1} color="var(--mantine-color-dimmed)" />}
          title="No attributes defined yet"
          description="Attributes define the fields that each word in your language will have."
          action={
            canAdminister
              ? {
                  label: 'Create your first attribute',
                  icon: <IconPlus size={16} />,
                  onClick: openCreate,
                }
              : undefined
          }
        />
      ) : (
        <Stack gap="xs">
          <SortableList
            items={attributes}
            onReorder={(attributeIds) => reorderMutation.mutate(attributeIds)}
            disabled={reorderMutation.isPending || !canAdminister}
            renderItem={(attr, _isDragging, dragHandleProps) => {
              const badges: { label: string; color?: string }[] = [
                { label: AttributeTypeLabel(attr.type), color: TYPE_COLORS[attr.type] ?? 'gray' },
              ];
              if (attr.uniqueMode && attr.uniqueMode !== 'off') {
                badges.push({
                  label: attr.uniqueMode === 'case_insensitive' ? 'Unique (CI)' : 'Unique',
                  color: 'blue',
                });
              }
              return (
                <ExpandableCrudRow
                  title={attr.name}
                  badges={badges}
                  meta={
                    attr.description ? (
                      <Text c="dimmed" size="xs" truncate style={{ minWidth: 0 }}>
                        {attr.description}
                      </Text>
                    ) : undefined
                  }
                  rightSlot={
                    attr.required ? (
                      <Badge size="sm" variant="dot" color="red">
                        Required
                      </Badge>
                    ) : undefined
                  }
                  expanded={expandedId === attr.id}
                  onToggle={() => handleHeaderClick(attr)}
                  onDelete={canAdminister ? () => handleOpenDelete(attr) : undefined}
                  dragHandle={canAdminister ? dragHandleProps : undefined}
                  rowLabel={attr.name}
                  deleteAriaLabel={`Delete ${attr.name}`}
                  expandedContent={
                    expandedId === attr.id && (
                      <div style={{ paddingTop: 12, borderTop: '1px solid var(--mantine-color-default-border)' }}>
                        <AttributeForm
                          form={editForm}
                          onSubmit={(values) => handleEdit(attr.id, values)}
                          isPending={updateMutation.isPending}
                          errorMessage={
                            updateMutation.isError
                              ? getApiErrorMessage(updateMutation.error, 'Failed to save the attribute.')
                              : undefined
                          }
                          onCancel={() => toggleExpanded(attr)}
                          submitLabel="Save Changes"
                          attribute={attr}
                          readOnly={!canAdminister}
                        />
                      </div>
                    )
                  }
                />
              );
            }}
          />
        </Stack>
      )}

      {/* Create Modal */}
      <Modal
        opened={createOpened}
        onClose={handleCloseCreate}
        title="Add Attribute"
        size="md"
        closeOnClickOutside={false}
      >
        <AttributeForm
          form={createForm}
          onSubmit={handleCreate}
          isPending={createMutation.isPending}
          errorMessage={
            createMutation.isError
              ? getApiErrorMessage(createMutation.error, 'Failed to create the attribute.')
              : undefined
          }
          onCancel={handleCloseCreate}
          submitLabel="Create Attribute"
        />
      </Modal>

      <DeleteConfirmModal
        target={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        entityLabel="Attribute"
        projectId={projectId!}
        warning="Words will no longer show this attribute's values. Deleting is refused while a rule or builder reads it."
        mutation={deleteMutation}
        onConfirm={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)}
      />
    </Stack>
  );
}
