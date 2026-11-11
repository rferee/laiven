import { useState } from 'react';
import { useParams } from 'react-router-dom';
import {
  Button,
  Group,
  Stack,
  Text,
  TextInput,
  Select,
  Modal,
  ActionIcon,
  Alert,
  CloseButton,
  Box,
  SegmentedControl,
  Switch,
} from '@mantine/core';
import { useForm, type UseFormReturnType } from '@mantine/form';
import { randomId, useDisclosure } from '@mantine/hooks';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  IconPlus,
  IconDatabase,
  IconGripVertical,
} from '@tabler/icons-react';
import DeleteConfirmModal, { confirmAction, confirmDiscardChanges } from '@/components/DeleteConfirmModal';
import LoadErrorAlert from '@/components/LoadErrorAlert';
import SortableList from '@/components/SortableList';
import PageHeader from '@/components/PageHeader';
import SkeletonList from '@/components/SkeletonList';
import EmptyStateCard from '@/components/EmptyStateCard';
import ExpandableCrudRow from '@/components/ExpandableCrudRow';
import { useProjectRole } from '@/hooks/useProjectRole';
import { useRegenerationReport } from '@/hooks/useRegenerationReport';
import { getApiErrorMessage } from '@/utils/errors';
import { characterCount, nfcCharacterCount } from '@/utils/validation';
import {
  getVariables,
  createVariable,
  updateVariable,
  deleteVariable,
  type Variable,
  type CreateVariableData,
  type UpdateVariableData,
} from '@/api/variables';

/** These errors show in the form, so the app-wide notification stays out of it. */
const shownInForm = () => undefined;

const MAX_NAME_LENGTH = 300;
const MAX_ITEM_LENGTH = 1000;

const DATA_TYPES: { value: Variable['dataType']; label: string }[] = [
  { value: 'string', label: 'String' },
  { value: 'one-of', label: 'One-of' },
  { value: 'integer', label: 'Integer' },
  { value: 'boolean', label: 'Boolean' },
];

const BOOLEAN_OPTIONS = [
  { value: 'true', label: 'True' },
  { value: 'false', label: 'False' },
];

const KIND_OPTIONS = [
  { value: 'constant', label: 'Constant (Single Value)' },
  { value: 'array', label: 'Array (List of Values)' },
];

const TYPE_COLORS: Record<string, string> = {
  string: 'blue',
  'one-of': 'violet',
  integer: 'teal',
  boolean: 'orange',
};

/** `id` keeps a row's identity while the list is reordered. */
interface FormItem {
  id: string;
  value: string;
}

/** A constant is an item list that holds one value, so switching kind can't lose track of it. */
interface VariableFormValues {
  name: string;
  kind: 'constant' | 'array';
  dataType: Variable['dataType'];
  items: FormItem[];
  /** The "Add new item" box. Text left there is saved with the list, not dropped. */
  pendingItem: string;
  /** A constant stored with no value: editing its name doesn't have to give it one. */
  storedWithoutValue: boolean;
}

function quoted(value: string): string {
  return `"${value.length > 40 ? `${value.slice(0, 40)}...` : value}"`;
}

/**
 * A string or one-of value is a literal: the engine converts only integers and booleans,
 * and hands these to graphs as the text they are, which a concatenation or a comparison
 * can tell apart by a single space. So it is stored exactly as it stands, and it may be
 * empty. The server reads numbers past their spaces.
 */
function isLiteralText(dataType: Variable['dataType']): boolean {
  return dataType === 'string' || dataType === 'one-of';
}

function storedValue(value: string, dataType: Variable['dataType']): string {
  return isLiteralText(dataType) ? value : value.trim();
}

/** Values are never converted: one that doesn't fit the data type is reported as it stands. */
function valueProblem(value: string, dataType: Variable['dataType']): string | null {
  const stored = storedValue(value, dataType);
  if (!stored && !isLiteralText(dataType)) return 'Value is required';
  if (characterCount(stored) > MAX_ITEM_LENGTH) return `A value must be at most ${MAX_ITEM_LENGTH} characters`;
  // Digits beyond the range a number holds exactly are fine: the engine keeps them as digits.
  if (dataType === 'integer' && !(/^[+-]?\d+$/.test(stored) && Number.isInteger(Number(stored)))) {
    return `${quoted(stored)} is not a whole number`;
  }
  if (dataType === 'boolean' && stored !== 'true' && stored !== 'false') {
    return `${quoted(stored)} is not true or false`;
  }
  return null;
}

/** A list may hold a value twice, and the graphs reading it see both. This only points it out. */
function repeatNotes(items: FormItem[], dataType: Variable['dataType']): (string | null)[] {
  const seen = new Set<string>();
  return items.map((item) => {
    const stored = storedValue(item.value, dataType);
    if (seen.has(stored)) return 'Also earlier in the list';
    seen.add(stored);
    return null;
  });
}

/** What the "Add new item" box adds to the list on save. A boolean list adds as it is picked. */
function pendingValue({ kind, dataType, pendingItem }: VariableFormValues): string {
  return kind === 'array' && dataType !== 'boolean' ? storedValue(pendingItem, dataType) : '';
}

function validateItems(items: FormItem[], values: VariableFormValues): string | null {
  if (values.kind === 'constant') {
    // The switch shows an unset boolean as false, and that is what gets saved.
    if (values.dataType === 'boolean' && items.length === 0) return null;
    // Nothing entered isn't the same as an entered empty string.
    if (items.length === 0) return values.storedWithoutValue ? null : 'Value is required';
    return valueProblem(items[0].value, values.dataType);
  }
  return items.some((item) => valueProblem(item.value, values.dataType)) ? 'Fix the highlighted values' : null;
}

function toItemsPayload(values: VariableFormValues) {
  const { kind, dataType, items } = values;
  if (kind === 'constant' && dataType === 'boolean' && items.length === 0) return [{ value: 'false' }];
  const pending = pendingValue(values);
  return [...items.map((item) => storedValue(item.value, dataType)), ...(pending ? [pending] : [])].map((value) => ({ value }));
}

function useVariableForm() {
  return useForm<VariableFormValues>({
    initialValues: {
      name: '',
      kind: 'array',
      dataType: 'string',
      items: [],
      pendingItem: '',
      storedWithoutValue: false,
    },
    validate: {
      name: (v) => {
        if (!v.trim()) return 'Name is required';
        return nfcCharacterCount(v.trim()) > MAX_NAME_LENGTH ? `Name must be at most ${MAX_NAME_LENGTH} characters` : null;
      },
      items: validateItems,
      pendingItem: (_value, values) => {
        const pending = pendingValue(values);
        return pending ? valueProblem(pending, values.dataType) : null;
      },
    },
  });
}

interface ConstantValueInputProps {
  value: string;
  onChange: (value: string) => void;
  dataType: Variable['dataType'];
  error?: string | null;
}

function ConstantValueInput({ value, onChange, dataType, error }: ConstantValueInputProps) {
  if (dataType === 'boolean') {
    return (
      <Switch
        label="Value"
        size="sm"
        checked={value === 'true'}
        onChange={(e) => onChange(e.currentTarget.checked ? 'true' : 'false')}
        error={error}
      />
    );
  }
  return (
    <TextInput
      label="Value"
      size="sm"
      withAsterisk
      inputMode={dataType === 'integer' ? 'numeric' : undefined}
      placeholder={dataType === 'integer' ? 'Whole number' : 'Enter constant value'}
      value={value}
      onChange={(e) => onChange(e.currentTarget.value)}
      error={error}
    />
  );
}

interface ItemValueInputProps {
  value: string;
  onChange: (value: string) => void;
  dataType: Variable['dataType'];
  error: string | null;
  note: string | null;
}

function ItemValueInput({ value, onChange, dataType, error, note }: ItemValueInputProps) {
  if (dataType === 'boolean') {
    return (
      <Select
        size="xs"
        value={value === 'true' || value === 'false' ? value : null}
        data={BOOLEAN_OPTIONS}
        allowDeselect={false}
        style={{ flex: 1 }}
        onChange={(val) => onChange(val ?? '')}
        error={error}
        description={note}
      />
    );
  }
  return (
    <TextInput
      size="xs"
      inputMode={dataType === 'integer' ? 'numeric' : undefined}
      value={value}
      style={{ flex: 1 }}
      onChange={(e) => onChange(e.currentTarget.value)}
      error={error}
      description={note}
    />
  );
}

interface ItemsEditorProps {
  items: FormItem[];
  onChange: (items: FormItem[]) => void;
  dataType: Variable['dataType'];
  error?: string | null;
  newValue: string;
  onNewValueChange: (value: string) => void;
  /** Why saving refused the text in the "Add new item" box. */
  newValueSaveError?: string | null;
}

function ItemsEditor({ items, onChange, dataType, error, newValue, onNewValueChange, newValueSaveError }: ItemsEditorProps) {
  const [newValueError, setNewValueError] = useState<string | null>(null);

  const notes = repeatNotes(items, dataType);
  const noteById = new Map(items.map((item, index) => [item.id, notes[index]]));

  const addItem = (value: string) => {
    const stored = storedValue(value, dataType);
    if (!stored) return;
    const problem = valueProblem(stored, dataType);
    setNewValueError(problem);
    if (problem) return;
    onChange([...items, { id: randomId(), value: stored }]);
    onNewValueChange('');
  };

  const handleNewValueChange = (value: string) => {
    onNewValueChange(value);
    setNewValueError(null);
  };

  const handleNewValueKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addItem(newValue);
    }
  };

  const handleReorder = (newIds: string[]) => {
    const byId = new Map(items.map((item) => [item.id, item]));
    onChange(newIds.map((id) => byId.get(id)!));
  };

  return (
    <Box>
      <Text size="sm" fw={500} mb={4}>
        Items ({items.length})
      </Text>
      <Stack gap={4}>
        {items.length > 0 && (
          <SortableList
            items={items}
            onReorder={handleReorder}
            renderItem={(item, _isDragging, dragHandleProps) => (
              <Group gap="xs" wrap="nowrap" align="flex-start">
                <ActionIcon
                  variant="subtle"
                  size="xs"
                  color="gray"
                  mt={4}
                  ref={dragHandleProps.ref}
                  {...dragHandleProps.attributes}
                  {...dragHandleProps.listeners}
                  style={dragHandleProps.style}
                  aria-label={`Reorder ${item.value}`}
                >
                  <IconGripVertical size={14} />
                </ActionIcon>
                <ItemValueInput
                  value={item.value}
                  dataType={dataType}
                  error={valueProblem(item.value, dataType)}
                  note={noteById.get(item.id) ?? null}
                  onChange={(value) =>
                    onChange(items.map((other) => (other.id === item.id ? { ...other, value } : other)))
                  }
                />
                <CloseButton
                  size="xs"
                  mt={4}
                  aria-label={`Remove ${item.value}`}
                  onClick={() => onChange(items.filter((other) => other.id !== item.id))}
                />
              </Group>
            )}
          />
        )}
        <Group gap="xs" wrap="nowrap" align="flex-start">
          <Box w={24} style={{ flexShrink: 0 }} />
          {dataType === 'boolean' ? (
            <Select
              size="xs"
              placeholder="Add new item..."
              value={null}
              data={BOOLEAN_OPTIONS}
              style={{ flex: 1 }}
              error={newValueError}
              onChange={(val) => val && addItem(val)}
            />
          ) : (
            <TextInput
              size="xs"
              inputMode={dataType === 'integer' ? 'numeric' : undefined}
              placeholder="Add new item..."
              value={newValue}
              style={{ flex: 1 }}
              error={newValueError ?? newValueSaveError}
              onChange={(e) => handleNewValueChange(e.currentTarget.value)}
              onKeyDown={handleNewValueKeyDown}
            />
          )}
          {dataType !== 'boolean' && (
            <Button size="compact-xs" variant="light" mt={3} onClick={() => addItem(newValue)}>
              Add
            </Button>
          )}
        </Group>
        {error && (
          <Text size="xs" c="red">
            {error}
          </Text>
        )}
      </Stack>
    </Box>
  );
}

interface VariableFormProps {
  form: UseFormReturnType<VariableFormValues>;
  onSubmit: (values: VariableFormValues) => void;
  isPending: boolean;
  errorMessage?: string;
  onCancel: () => void;
  submitLabel: string;
  isCreate: boolean;
  /** Shows the values for someone who can't change them. */
  readOnly?: boolean;
}

function VariableForm({
  form,
  onSubmit,
  isPending,
  errorMessage,
  onCancel,
  submitLabel,
  isCreate,
  readOnly = false,
}: VariableFormProps) {
  const buttonSize = isCreate ? 'sm' : 'xs';
  const { kind, dataType, items } = form.values;
  const constantValue = items[0]?.value ?? '';

  const handleKindChange = (next: VariableFormValues['kind']) => {
    if (next === 'constant' && items.length > 1) {
      confirmAction({
        title: 'Keep only the first value?',
        message: `A constant holds one value. Switching keeps ${quoted(items[0].value)} and removes the other ${items.length - 1} when you save.`,
        confirmLabel: 'Switch to constant',
        onConfirm: () => form.setValues({ kind: next, items: [items[0]] }),
      });
      return;
    }
    form.setFieldValue('kind', next);
  };

  const handleConstantChange = (value: string) => {
    // Literal text that was typed and cleared is the empty string. Only numbers need a value.
    const cleared = value === '' && (!isLiteralText(dataType) || items.length === 0);
    form.setFieldValue('items', cleared ? [] : [{ id: items[0]?.id ?? randomId(), value }]);
  };

  return (
    <form onSubmit={form.onSubmit(onSubmit)}>
      {/* A save that lands closes or resets the form, so what's typed meanwhile would be lost. */}
      <fieldset disabled={readOnly || isPending} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <Stack gap="sm">
          <TextInput
            label="Name"
            placeholder="e.g. Vowels, Consonant Classes"
            withAsterisk
            autoFocus={isCreate}
            {...form.getInputProps('name')}
          />
          <Box>
            <Text size="sm" fw={500} mb={4}>
              Kind
            </Text>
            <SegmentedControl
              fullWidth
              size="xs"
              data={KIND_OPTIONS}
              value={kind}
              onChange={(val) => handleKindChange(val as VariableFormValues['kind'])}
            />
          </Box>
          <Select
            label="Data Type"
            data={DATA_TYPES}
            withAsterisk
            allowDeselect={false}
            {...form.getInputProps('dataType')}
          />
          {kind === 'constant' ? (
            <ConstantValueInput
              value={constantValue}
              onChange={handleConstantChange}
              dataType={dataType}
              error={(form.errors.items as string | undefined) ?? (constantValue ? valueProblem(constantValue, dataType) : null)}
            />
          ) : (
            <ItemsEditor
              items={items}
              onChange={(next) => form.setFieldValue('items', next)}
              dataType={dataType}
              error={form.errors.items as string | undefined}
              newValue={form.values.pendingItem}
              onNewValueChange={(value) => form.setFieldValue('pendingItem', value)}
              newValueSaveError={form.errors.pendingItem as string | undefined}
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

export default function VariablesPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();
  const [createOpened, { open: openCreate, close: closeCreate }] = useDisclosure(false);
  const [deleteTarget, setDeleteTarget] = useState<Variable | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const { report: reportRegeneration } = useRegenerationReport(projectId);
  const { canAdminister } = useProjectRole(projectId);

  const { data, isLoading, error, refetch, isRefetching } = useQuery({
    queryKey: ['projects', projectId, 'variables'],
    queryFn: () => getVariables(projectId!),
    enabled: !!projectId,
  });

  const variables = data?.items ?? [];

  const createForm = useVariableForm();
  const editForm = useVariableForm();

  const createMutation = useMutation({
    mutationFn: (payload: CreateVariableData) => createVariable(projectId!, payload),
    onSuccess: (created) => {
      reportRegeneration(created.regeneration);
      queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'variables'] });
      closeCreate();
      createForm.reset();
    },
    onError: shownInForm,
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: UpdateVariableData }) =>
      updateVariable(projectId!, id, payload),
    onSuccess: (updated) => {
      reportRegeneration(updated.regeneration);
      queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'variables'] });
      setExpandedId(null);
    },
    onError: shownInForm,
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteVariable(projectId!, id),
    onSuccess: (_result, id) => {
      setExpandedId((current) => (current === id ? null : current));
      queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'variables'] });
      setDeleteTarget(null);
    },
    onError: shownInForm,
  });

  const handleCreate = (values: VariableFormValues) => {
    createMutation.mutate({
      name: values.name.trim(),
      kind: values.kind,
      dataType: values.dataType,
      items: toItemsPayload(values),
    });
  };

  const handleEdit = (id: string, values: VariableFormValues) => {
    updateMutation.mutate({
      id,
      payload: {
        name: values.name.trim(),
        kind: values.kind,
        dataType: values.dataType,
        items: toItemsPayload(values),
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

  const toggleExpanded = (v: Variable) => {
    updateMutation.reset();
    if (expandedId === v.id) {
      setExpandedId(null);
      return;
    }
    const values: VariableFormValues = {
      name: v.name,
      kind: v.kind ?? 'array',
      dataType: v.dataType,
      items: v.items.map((item) => ({ id: randomId(), value: String(item.value) })),
      pendingItem: '',
      storedWithoutValue: v.items.length === 0,
    };
    setExpandedId(v.id);
    editForm.setValues(values);
    editForm.resetDirty(values);
    editForm.clearErrors();
  };

  const handleHeaderClick = (v: Variable) => {
    // The open row waits for its save, so the outcome lands in the form it came from.
    if (updateMutation.isPending) return;
    if (expandedId && editForm.isDirty()) {
      confirmDiscardChanges(() => toggleExpanded(v));
    } else {
      toggleExpanded(v);
    }
  };

  const handleOpenDelete = (v: Variable) => {
    deleteMutation.reset();
    setDeleteTarget(v);
  };

  if (error) {
    return (
      <LoadErrorAlert
        error={error}
        fallback="Failed to load variables."
        onRetry={() => refetch()}
        retrying={isRefetching}
      />
    );
  }

  return (
    <Stack gap="lg">
      <PageHeader
        icon={<IconDatabase size={28} stroke={1.5} />}
        title="Variables"
        description="Reusable constants and value lists referenced by rules and builders."
        actions={
          canAdminister && (
            <Button size="sm" leftSection={<IconPlus size={16} />} onClick={openCreate}>
              Add Variable
            </Button>
          )
        }
      />

      {isLoading ? (
        <SkeletonList height={72} />
      ) : variables.length === 0 ? (
        <EmptyStateCard
          icon={<IconDatabase size={48} stroke={1} color="var(--mantine-color-dimmed)" />}
          title="No variables defined yet"
          description="Variables are reusable constants and value lists referenced by rules and builders."
          action={
            canAdminister
              ? {
                  label: 'Create your first variable',
                  icon: <IconPlus size={16} />,
                  onClick: openCreate,
                }
              : undefined
          }
        />
      ) : (
        <Stack gap="xs">
          {variables.map((v) => (
            <ExpandableCrudRow
              key={v.id}
              title={v.name}
              badges={[
                { label: v.kind === 'constant' ? 'Constant' : 'Array', color: 'gray' },
                { label: v.dataType, color: TYPE_COLORS[v.dataType] ?? 'gray' },
              ]}
              meta={
                <Text c="dimmed" size="xs">
                  {v.items.length} item{v.items.length !== 1 ? 's' : ''}
                </Text>
              }
              expanded={expandedId === v.id}
              onToggle={() => handleHeaderClick(v)}
              onDelete={canAdminister ? () => handleOpenDelete(v) : undefined}
              rowLabel={v.name}
              deleteAriaLabel={`Delete ${v.name}`}
              expandedContent={
                expandedId === v.id && (
                  <div style={{ paddingTop: 12, borderTop: '1px solid var(--mantine-color-default-border)' }}>
                    <VariableForm
                      form={editForm}
                      onSubmit={(values) => handleEdit(v.id, values)}
                      isPending={updateMutation.isPending}
                      errorMessage={
                        updateMutation.isError
                          ? getApiErrorMessage(updateMutation.error, 'Failed to save the variable.')
                          : undefined
                      }
                      onCancel={() => toggleExpanded(v)}
                      submitLabel="Save Changes"
                      isCreate={false}
                      readOnly={!canAdminister}
                    />
                  </div>
                )
              }
            />
          ))}
        </Stack>
      )}

      {/* Create Modal */}
      <Modal
        opened={createOpened}
        onClose={handleCloseCreate}
        title="Add Variable"
        size="lg"
        closeOnClickOutside={false}
      >
        <VariableForm
          form={createForm}
          onSubmit={handleCreate}
          isPending={createMutation.isPending}
          errorMessage={
            createMutation.isError
              ? getApiErrorMessage(createMutation.error, 'Failed to create the variable.')
              : undefined
          }
          onCancel={handleCloseCreate}
          submitLabel="Create Variable"
          isCreate
        />
      </Modal>

      <DeleteConfirmModal
        target={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        entityLabel="Variable"
        projectId={projectId!}
        warning="Deleting is refused while a rule or builder reads this variable."
        mutation={deleteMutation}
        onConfirm={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)}
      />
    </Stack>
  );
}
