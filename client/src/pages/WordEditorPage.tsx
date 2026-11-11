import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useBlocker, useLocation, useParams, useNavigate, type BlockerFunction } from 'react-router-dom';
import { useInfiniteQuery, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Center,
  Collapse,
  Divider,
  Grid,
  Group,
  Loader,
  NumberInput,
  Paper,
  SegmentedControl,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  ThemeIcon,
  Title,
  Tooltip,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { modals } from '@mantine/modals';
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconArrowLeft,
  IconArrowRight,
  IconAsterisk,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCircleCheck,
  IconCircleX,
  IconClock,
  IconDeviceFloppy,
  IconHistory,
  IconMinus,
  IconPlus,
  IconRefresh,
  IconRestore,
  IconTrash,
} from '@tabler/icons-react';
import type { Attribute } from '@/api/attributes';
import type { DerivativeType } from '@/api/derivative-types';
import {
  getWord,
  createWord,
  updateWord,
  deleteWord,
  getWordVersions,
  getWordVersion,
  invalidateWordLists,
  restoreWordVersion,
  setDerivativeValue,
  resetDerivative,
  type DerivativeIssue,
  type Word,
  type WordRestoreResult,
  type WordSnapshot,
  type WordVersion,
  type WordVersionSummary,
  type DerivativeValue,
} from '@/api/words';
import {
  validateWordLive,
  type WordValidationError,
  type WordValidationResponse as LiveValidationResult,
} from '@/api/words-validate';
import LoadErrorAlert from '@/components/LoadErrorAlert';
import { formatAttributeValue, formatDateTime } from '@/utils/format';
import { getApiErrorCode, getApiErrorMessage, getApiErrorStatus } from '@/utils/errors';
import { useAttributes, useDerivativeTypes } from '@/hooks/useProjectConfig';

function changeTypeBadgeColor(ct: string): string {
  switch (ct) {
    case 'created':
      return 'green';
    case 'updated':
      return 'blue';
    case 'deleted':
      return 'red';
    case 'cascade':
      return 'atlantis';
    default:
      return 'gray';
  }
}

function changeTypeLabel(ct: string): string {
  return ct === 'cascade' ? 'auto-update' : ct;
}

/** The validation problems of a failed save or restore, from the response body. */
function responseIssues(err: unknown): {
  errors?: WordValidationError[];
  warnings?: WordValidationError[];
} {
  const body = (err as { response?: { data?: unknown } })?.response?.data;
  return typeof body === 'object' && body !== null ? body : {};
}

/** The rules a refused change fails, as one line, or null when the response names none. */
function refusedRules(err: unknown): string | null {
  const { errors } = responseIssues(err);
  if (!Array.isArray(errors) || errors.length === 0) return null;
  return errors.map((e) => `${e.ruleName}: ${e.message ?? 'Validation failed'}`).join(' ');
}

/**
 * Sorts validation issues by the form field each one belongs to: a rule names
 * the attributes it read, a built-in check names its attribute. Issues that
 * reach no field on this form are returned apart, since nothing can highlight them.
 */
function issuesToFieldMap(
  issues: WordValidationError[],
  attributeIdToIdentifier: Map<string, string>,
  fallbackMessage: string,
): { fields: Record<string, string>; unattributed: string[] } {
  const identifiers = new Set(attributeIdToIdentifier.values());
  const fields: Record<string, string> = {};
  const unattributed: string[] = [];
  for (const issue of issues) {
    const label = `${issue.ruleName}: ${issue.message || fallbackMessage}`;
    const keys = new Set(issue.touchedAttributes ?? []);
    if (issue.attributeId) {
      keys.add(attributeIdToIdentifier.get(issue.attributeId) ?? issue.attributeId);
    }
    const onForm = [...keys].filter((key) => identifiers.has(key));
    if (onForm.length === 0) unattributed.push(label);
    for (const key of onForm) {
      if (!fields[key]) fields[key] = label;
    }
  }
  return { fields, unattributed };
}

/** Whether a draft value would be stored as the saved one: the server trims and normalizes text. */
function sameStoredValue(draft: unknown, saved: unknown): boolean {
  const canonical = (value: unknown) =>
    typeof value === 'string' ? value.normalize('NFC').trim() : value;
  return valuesEqual(canonical(draft), canonical(saved));
}

const DELETED_ATTRIBUTE_KEY = 'deleted:';

/** A version's values by today's identifiers. Older snapshots only hold identifiers. */
function snapshotValues(snapshot: WordSnapshot, attributes: Attribute[]): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const attr of attributes) {
    // A snapshot with ids is the whole truth. An identifier found in it may have been a
    // deleted attribute's, since reused, and that value isn't this attribute's.
    values[attr.identifier] = snapshot.attributeValuesById
      ? snapshot.attributeValuesById[attr.id]
      : snapshot.attributeValues?.[attr.identifier];
  }
  return values;
}

/**
 * A version's values for comparing, by today's identifiers. A deleted attribute's value
 * gets a key of its own, as a new attribute may have taken its identifier since.
 */
function snapshotDiffValues(snapshot: WordSnapshot, attributes: Attribute[]): Record<string, unknown> {
  if (!snapshot.attributeValuesById) return snapshot.attributeValues ?? {};
  const identifiers = new Map(attributes.map((attr) => [attr.id, attr.identifier]));
  return Object.fromEntries(
    Object.entries(snapshot.attributeValuesById).map(([id, value]) => [
      identifiers.get(id) ?? `${DELETED_ATTRIBUTE_KEY}${id}`,
      value,
    ]),
  );
}

interface AttributeFieldProps {
  attribute: Attribute;
  value: unknown;
  onChange: (identifier: string, value: unknown) => void;
  onBlur?: (identifier: string) => void;
  error?: string;
  warning?: string;
  disabled?: boolean;
}

function AttributeField({
  attribute,
  value,
  onChange,
  onBlur,
  error,
  warning,
  disabled,
}: AttributeFieldProps) {
  const handleBlur = () => {
    if (onBlur) onBlur(attribute.identifier);
  };
  const label = (
    <Group gap={4}>
      <Text size="sm" fw={500}>
        {attribute.name}
      </Text>
      {attribute.required && (
        <Text size="xs" c="red" component="span">
          *
        </Text>
      )}
    </Group>
  );

  const description = attribute.description || undefined;

  const fieldNode = (() => {
    switch (attribute.type) {
      case 'string':
        return (
          <TextInput
            label={label}
            description={description}
            value={value != null ? String(value) : ''}
            onChange={(e) => onChange(attribute.identifier, e.currentTarget.value)}
            onBlur={handleBlur}
            error={error}
            disabled={disabled}
          />
        );

      case 'one-of':
        return (
          <Select
            label={label}
            description={description}
            data={(attribute.options ?? []).map((o) => ({ value: o, label: o }))}
            value={value != null ? String(value) : null}
            onChange={(val) => onChange(attribute.identifier, val)}
            onBlur={handleBlur}
            error={error}
            disabled={disabled}
            searchable
            clearable
            placeholder="Select..."
          />
        );

      case 'integer':
        return (
          <NumberInput
            label={label}
            description={description}
            // A partly typed number such as "-" has to stay in the box.
            value={typeof value === 'number' || typeof value === 'string' ? value : ''}
            onChange={(val) =>
              onChange(attribute.identifier, val === '' ? null : val)
            }
            onBlur={handleBlur}
            error={error}
            disabled={disabled}
            allowDecimal={false}
          />
        );

      case 'boolean':
        return (
          <Box onBlur={handleBlur}>
            <Text size="sm" fw={500} mb={4}>
              {attribute.name}
              {attribute.required && (
                <Text size="xs" c="red" component="span">
                  {' '}
                  *
                </Text>
              )}
            </Text>
            {description && (
              <Text size="xs" c="dimmed" mb={4}>
                {description}
              </Text>
            )}
            {/* Never set is its own state: only a choice made here is stored. */}
            <SegmentedControl
              size="xs"
              aria-label={attribute.name}
              data={[
                { label: 'Not set', value: 'unset' },
                { label: 'No', value: 'false' },
                { label: 'Yes', value: 'true' },
              ]}
              value={value === true ? 'true' : value === false ? 'false' : 'unset'}
              onChange={(choice) =>
                onChange(attribute.identifier, choice === 'unset' ? null : choice === 'true')
              }
              disabled={disabled}
            />
            {error && (
              <Text size="xs" c="red" mt={2}>
                {error}
              </Text>
            )}
          </Box>
        );

      case 'single-relation':
        return (
          <TextInput
            label={label}
            description={
              description
                ? `${description} (Enter word ID)`
                : 'Enter word ID'
            }
            value={value != null ? String(value) : ''}
            onChange={(e) =>
              onChange(attribute.identifier, e.currentTarget.value || null)
            }
            onBlur={handleBlur}
            error={error}
            disabled={disabled}
            placeholder="Word ID..."
          />
        );

      case 'multiple-relation':
        return (
          <MultipleRelationInput
            label={label}
            description={
              description
                ? `${description} (Comma-separated word IDs)`
                : 'Comma-separated word IDs'
            }
            value={value}
            onChange={(ids) => onChange(attribute.identifier, ids)}
            onBlur={handleBlur}
            error={error}
            disabled={disabled}
          />
        );

      default:
        return (
          <TextInput
            label={label}
            value={value != null ? String(value) : ''}
            onChange={(e) => onChange(attribute.identifier, e.currentTarget.value)}
            onBlur={handleBlur}
            error={error}
            disabled={disabled}
          />
        );
    }
  })();

  return (
    <Box>
      {fieldNode}
      {warning && !error && (
        <Alert color="sunset" variant="light" mt={4} p="xs" radius="sm">
          <Text size="xs">{warning}</Text>
        </Alert>
      )}
    </Box>
  );
}

function parseWordIds(text: string): string[] {
  return text
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

interface MultipleRelationInputProps {
  label: React.ReactNode;
  description: string;
  value: unknown;
  onChange: (ids: string[] | null) => void;
  onBlur: () => void;
  error?: string;
  disabled?: boolean;
}

function MultipleRelationInput({
  label,
  description,
  value,
  onChange,
  onBlur,
  error,
  disabled,
}: MultipleRelationInputProps) {
  const ids = Array.isArray(value) ? (value as string[]) : [];
  // The box keeps what was typed, such as the comma before the next ID.
  const [text, setText] = useState(ids.join(', '));

  // Follow a value set from elsewhere: a saved word, a restore, a past version.
  const idsKey = ids.join(',');
  useEffect(() => {
    setText((current) => (parseWordIds(current).join(',') === idsKey ? current : idsKey.replaceAll(',', ', ')));
  }, [idsKey]);

  return (
    <TextInput
      label={label}
      description={description}
      value={text}
      onChange={(e) => {
        const raw = e.currentTarget.value;
        setText(raw);
        const parsed = parseWordIds(raw);
        onChange(parsed.length > 0 ? parsed : null);
      }}
      onBlur={onBlur}
      error={error}
      disabled={disabled}
      placeholder="id1, id2, ..."
    />
  );
}

interface DerivativeRowProps {
  derivativeTypeId: string;
  name: string;
  derivativeValue: DerivativeValue | undefined;
  projectId: string;
  wordId: string;
  onUpdate?: (issues: DerivativeIssue[]) => Promise<unknown>;
  /** A past version: nothing here can change the word. */
  readOnly?: boolean;
  /** A value the word doesn't currently qualify to show. It can be reset, not edited. */
  notApplicable?: boolean;
}

function DerivativeRow({
  derivativeTypeId,
  name,
  derivativeValue,
  projectId,
  wordId,
  onUpdate,
  readOnly = false,
  notApplicable = false,
}: DerivativeRowProps) {
  const currentValue = derivativeValue?.value ?? '';
  const [editValue, setEditValue] = useState(currentValue);
  const [isEditing, setIsEditing] = useState(false);

  // Follow the stored value, except over text being typed.
  useEffect(() => {
    if (!isEditing) setEditValue(currentValue);
  }, [currentValue, isEditing]);

  // A refusal names the rules that failed, which stay up until read.
  const showFailure = (err: unknown, refused: string, fallback: string) => {
    const rules = refusedRules(err);
    notifications.show({
      title: 'Error',
      message: rules ? `${refused} ${rules}` : getApiErrorMessage(err, fallback),
      color: 'red',
      ...(rules ? { autoClose: false } : {}),
    });
  };

  const setValueMutation = useMutation({
    mutationFn: (value: string) =>
      setDerivativeValue(projectId, wordId, derivativeTypeId, value),
    onSuccess: async (result) => {
      if (result.applicable === false) {
        notifications.show({
          title: 'Saved, but not shown',
          message: `This word doesn't qualify for ${name} right now. The value is kept and comes back when it does.`,
          color: 'sunset',
          icon: <IconAlertTriangle size={16} />,
          autoClose: false,
        });
      } else {
        notifications.show({
          title: 'Derivative Updated',
          message: `${name} value saved.`,
          color: 'green',
          icon: <IconCheck size={16} />,
        });
      }
      await onUpdate?.(result.derivativeIssues ?? []);
      setIsEditing(false);
    },
    onError: (err) => showFailure(err, "The word wouldn't pass its rules with this value.", 'Failed to update derivative value.'),
  });

  const resetMutation = useMutation({
    mutationFn: () => resetDerivative(projectId, wordId, derivativeTypeId),
    onSuccess: async (result) => {
      notifications.show({
        title: 'Reset',
        message: `${name} reset to auto-generated value.`,
        color: 'blue',
        icon: <IconRefresh size={16} />,
      });
      await onUpdate?.(result.derivativeIssues ?? []);
      setIsEditing(false);
    },
    onError: (err) => showFailure(err, "The word wouldn't pass its rules with the auto-generated value.", 'Failed to reset derivative value.'),
  });

  const closeEditor = () => {
    setIsEditing(false);
    setEditValue(currentValue);
  };

  const handleSave = () => {
    // Saving pins the value as a manual edit, so only a real change may do that.
    const value = editValue.normalize('NFC').trim();
    if (value === currentValue) {
      closeEditor();
      return;
    }
    if (value === '') {
      modals.openConfirmModal({
        title: 'Save Empty Value',
        centered: true,
        children: (
          <Text size="sm">
            Save &quot;{name}&quot; as empty? It will stay empty and stop following
            the auto-generated value until you reset it.
          </Text>
        ),
        labels: { confirm: 'Save Empty', cancel: 'Cancel' },
        onConfirm: () => setValueMutation.mutate(value),
      });
      return;
    }
    setValueMutation.mutate(value);
  };

  const handleReset = () => {
    modals.openConfirmModal({
      title: 'Reset to Auto',
      centered: true,
      children: (
        <Text size="sm">
          Reset &quot;{name}&quot; to its auto-generated value?
          Your manual edit will be lost.
        </Text>
      ),
      labels: { confirm: 'Reset', cancel: 'Cancel' },
      confirmProps: { color: 'blue' },
      onConfirm: () => resetMutation.mutate(),
    });
  };

  const isUserModified = derivativeValue?.isUserModified ?? false;
  const suggestedValue = derivativeValue?.suggestedValue;
  // Either one closes the editor when it lands, which would drop anything typed meanwhile.
  const saving = setValueMutation.isPending || resetMutation.isPending;

  return (
    <Paper p="sm" withBorder radius="sm">
      <Stack gap="xs">
        <Group justify="space-between" align="center">
          <Group gap="xs">
            <Text size="sm" fw={600}>
              {name}
            </Text>
            {notApplicable && (
              <Badge size="xs" variant="light" color="gray">
                Not applicable
              </Badge>
            )}
            {isUserModified && (
              <Tooltip
                label={suggestedValue ? `Auto: ${suggestedValue}` : 'Manually edited'}
                withArrow
                position="top"
              >
                <Badge
                  size="xs"
                  variant="light"
                  color="sunset"
                  leftSection={<IconAsterisk size={10} />}
                >
                  Modified
                </Badge>
              </Tooltip>
            )}
          </Group>
          <Group gap="xs">
            {isUserModified && !readOnly && (
              <Tooltip label="Reset to auto-generated value">
                <ActionIcon
                  variant="subtle"
                  color="blue"
                  size="sm"
                  onClick={handleReset}
                  loading={resetMutation.isPending}
                >
                  <IconRefresh size={14} />
                </ActionIcon>
              </Tooltip>
            )}
          </Group>
        </Group>

        {readOnly || notApplicable ? (
          <Text size="sm" c={derivativeValue?.value ? undefined : 'dimmed'}>
            {derivativeValue?.value || '(empty)'}
          </Text>
        ) : isEditing ? (
          <Group gap="xs" align="flex-end">
            <TextInput
              value={editValue}
              onChange={(e) => setEditValue(e.currentTarget.value)}
              disabled={saving}
              size="sm"
              style={{ flex: 1 }}
              placeholder="Enter derivative value..."
            />
            <Button
              size="xs"
              onClick={handleSave}
              loading={setValueMutation.isPending}
            >
              Save
            </Button>
            <Button
              size="xs"
              variant="subtle"
              color="gray"
              onClick={closeEditor}
            >
              Cancel
            </Button>
          </Group>
        ) : (
          <Group gap="xs" align="center">
            <Text
              size="sm"
              c={derivativeValue?.value ? undefined : 'dimmed'}
              style={{ cursor: 'pointer', flex: 1 }}
              onClick={() => setIsEditing(true)}
            >
              {derivativeValue?.value || '(empty -- click to edit)'}
            </Text>
          </Group>
        )}

      </Stack>
    </Paper>
  );
}

/** Snapshots store no type names, and a deleted type is gone from the list that has them. */
const DELETED_TYPE_LABEL = 'Deleted type';

interface VersionDiffProps {
  leftVersion: WordVersion | null;
  rightVersion: WordVersion | null;
  attributes: Attribute[];
  derivativeTypes: DerivativeType[];
}

// Pending: fewer than two versions are here yet, so there's nothing to compare.
type DiffStatus = 'added' | 'removed' | 'changed' | 'unchanged' | 'pending';

interface DiffFieldRow {
  key: string;
  label: string;
  category: 'attribute' | 'derivative';
  before: unknown;
  after: unknown;
  status: DiffStatus;
}

// We intentionally diff only `attributeValues` and `derivatives` from the
// snapshot, so top-level metadata fields like `id`, `projectId`, `createdAt`,
// `updatedAt`, `deletedAt`, `createdBy`, `updatedBy`, and `versionNumber` are
// never shown in the diff.

function isEmptyValue(val: unknown): boolean {
  if (val === null || val === undefined) return true;
  if (typeof val === 'string' && val === '') return true;
  if (Array.isArray(val) && val.length === 0) return true;
  return false;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (isEmptyValue(a) && isEmptyValue(b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!valuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (
    typeof a === 'object' &&
    typeof b === 'object' &&
    a !== null &&
    b !== null
  ) {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  }
  return false;
}

// Background tint applied directly to Table.Td so the padding matches the
// field-name column (which has no tint). Keeps all three text columns at the
// same horizontal inset regardless of whether the row is highlighted.
function diffCellBackground(tone: 'before' | 'after' | 'neutral'): string | undefined {
  if (tone === 'before') return 'color-mix(in srgb, var(--mantine-color-red-4) 8%, transparent)';
  if (tone === 'after') return 'color-mix(in srgb, var(--mantine-color-green-4) 8%, transparent)';
  return undefined;
}

function DiffValueContent({ value }: { value: unknown }) {
  if (isEmptyValue(value)) {
    return (
      <Text size="sm" c="dimmed" fs="italic">
        (empty)
      </Text>
    );
  }

  const formatted = formatAttributeValue(value);
  const isLong = formatted.length > 40;

  return (
    <Text
      size="sm"
      style={{
        color: 'var(--mantine-color-dark-1)',
        wordBreak: 'break-word',
        whiteSpace: isLong ? 'pre-wrap' : undefined,
      }}
      lineClamp={isLong ? 4 : undefined}
    >
      {formatted}
    </Text>
  );
}

function StatusBadge({ status }: { status: DiffStatus }) {
  if (status === 'pending') return null;
  if (status === 'added') {
    return (
      <Badge
        size="xs"
        color="green"
        variant="light"
        leftSection={<IconPlus size={10} />}
      >
        Added
      </Badge>
    );
  }
  if (status === 'removed') {
    return (
      <Badge
        size="xs"
        color="red"
        variant="light"
        leftSection={<IconMinus size={10} />}
      >
        Removed
      </Badge>
    );
  }
  if (status === 'unchanged') {
    return (
      <Badge size="xs" color="gray" variant="light">
        Unchanged
      </Badge>
    );
  }
  return (
    <Badge size="xs" color="blue" variant="light">
      Changed
    </Badge>
  );
}

function VersionDiff({
  leftVersion,
  rightVersion,
  attributes,
  derivativeTypes,
}: VersionDiffProps) {
  // Panel is always rendered even when selection is partial — keeps layout
  // stable as the user toggles selections on/off. Null sides show as empty
  // columns; every field row still renders so the table height is steady.
  let beforeVersion: WordVersion | null = null;
  let afterVersion: WordVersion | null = null;
  if (leftVersion && rightVersion) {
    [beforeVersion, afterVersion] =
      leftVersion.versionNumber <= rightVersion.versionNumber
        ? [leftVersion, rightVersion]
        : [rightVersion, leftVersion];
  } else {
    // With a single version picked, populate the left ("Before") column —
    // feels more natural than anchoring the lone selection on the right.
    beforeVersion = leftVersion ?? rightVersion;
  }
  const comparing = !!beforeVersion && !!afterVersion;

  const beforeSnap: WordSnapshot = beforeVersion?.snapshot ?? {};
  const afterSnap: WordSnapshot = afterVersion?.snapshot ?? {};

  const beforeAttrs = snapshotDiffValues(beforeSnap, attributes);
  const afterAttrs = snapshotDiffValues(afterSnap, attributes);

  const rows: DiffFieldRow[] = [];

  // Always emit a row per field — unchanged ones are rendered dimmed so the
  // layout stays stable as the selection changes. This replaces the previous
  // "hide unchanged" behaviour which made the panel height jump.

  // Build the key list from the CURRENT attribute schema first (so fields
  // always appear in a predictable order regardless of which versions are
  // compared), then append anything that's in a snapshot but no longer in
  // the schema (renamed/deleted attributes).
  const attrKeys = new Set<string>([
    ...Object.keys(beforeAttrs),
    ...Object.keys(afterAttrs),
  ]);

  const orderedAttrKeys = [
    ...attributes.map((a) => a.identifier),
    ...Array.from(attrKeys).filter(
      (k) => !attributes.some((a) => a.identifier === k),
    ),
  ];

  for (const key of orderedAttrKeys) {
    const beforeVal = beforeAttrs[key];
    const afterVal = afterAttrs[key];

    const attr = attributes.find((a) => a.identifier === key);
    const label = attr?.name ?? (key.startsWith(DELETED_ATTRIBUTE_KEY) ? 'Deleted attribute' : key);

    let status: DiffStatus;
    if (!comparing) {
      status = 'pending';
    } else if (valuesEqual(beforeVal, afterVal)) {
      status = 'unchanged';
    } else if (isEmptyValue(beforeVal) && !isEmptyValue(afterVal)) {
      status = 'added';
    } else if (!isEmptyValue(beforeVal) && isEmptyValue(afterVal)) {
      status = 'removed';
    } else {
      status = 'changed';
    }

    rows.push({
      key: `attr:${key}`,
      label,
      category: 'attribute',
      before: beforeVal,
      after: afterVal,
      status,
    });
  }

  // A value kept for a type the word didn't qualify for wasn't showing at that version.
  const beforeDerivs = (beforeSnap.derivatives ?? []).filter((d) => d.applicable !== false);
  const afterDerivs = (afterSnap.derivatives ?? []).filter((d) => d.applicable !== false);

  const derivMapBefore = new Map(beforeDerivs.map((d) => [d.derivativeTypeId, d]));
  const derivMapAfter = new Map(afterDerivs.map((d) => [d.derivativeTypeId, d]));

  const derivIds = new Set<string>([
    ...derivMapBefore.keys(),
    ...derivMapAfter.keys(),
  ]);

  const orderedDerivIds = [
    ...derivativeTypes.map((dt) => dt.id),
    ...Array.from(derivIds).filter(
      (id) => !derivativeTypes.some((dt) => dt.id === id),
    ),
  ];

  for (const dtId of orderedDerivIds) {
    const before = derivMapBefore.get(dtId);
    const after = derivMapAfter.get(dtId);

    const beforeVal = before?.value ?? null;
    const afterVal = after?.value ?? null;

    // Skip derivative types that never existed on either snapshot AND aren't
    // in the current derivativeTypes list — nothing meaningful to show.
    if (!before && !after) continue;

    const dtName = derivativeTypes.find((dt) => dt.id === dtId)?.name ?? DELETED_TYPE_LABEL;

    let status: DiffStatus;
    if (!comparing) {
      status = 'pending';
    } else if (valuesEqual(beforeVal, afterVal)) {
      status = 'unchanged';
    } else if (!before || isEmptyValue(beforeVal)) {
      status = 'added';
    } else if (!after || isEmptyValue(afterVal)) {
      status = 'removed';
    } else {
      status = 'changed';
    }

    rows.push({
      key: `deriv:${dtId}`,
      label: `Derivative: ${dtName}`,
      category: 'derivative',
      before: beforeVal,
      after: afterVal,
      status,
    });
  }

  const unchangedCount = rows.filter((r) => r.status === 'unchanged').length;
  const changedCount = rows.length - unchangedCount;

  const beforeLabel = beforeVersion ? `v${beforeVersion.versionNumber}` : '—';
  const afterLabel = afterVersion ? `v${afterVersion.versionNumber}` : '—';

  return (
    <Paper withBorder radius="sm" p="md" style={{ overflow: 'auto' }}>
      <Group justify="space-between" align="center" mb="sm" wrap="nowrap">
        <Group gap="xs" align="center" wrap="nowrap">
          <Text size="sm" fw={600}>
            Comparing
          </Text>
          <Badge variant="light" color="red">
            {beforeLabel}
          </Badge>
          <ThemeIcon variant="transparent" size="sm" color="gray">
            <IconArrowRight size={14} />
          </ThemeIcon>
          <Badge variant="light" color="green">
            {afterLabel}
          </Badge>
        </Group>
        {comparing && (
          <Badge variant="outline" color={changedCount > 0 ? 'blue' : 'gray'}>
            {changedCount} {changedCount === 1 ? 'change' : 'changes'}
          </Badge>
        )}
      </Group>

      <Table striped highlightOnHover withTableBorder={false} verticalSpacing="xs">
        <Table.Thead>
          <Table.Tr>
            <Table.Th style={{ width: '28%' }}>Field</Table.Th>
            <Table.Th style={{ width: '32%' }}>
              Before ({beforeLabel})
            </Table.Th>
            <Table.Th style={{ width: 32 }}></Table.Th>
            <Table.Th style={{ width: '32%' }}>
              After ({afterLabel})
            </Table.Th>
            <Table.Th style={{ width: 90 }}>Status</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((row) => {
            const isUnchanged = row.status === 'unchanged';
            const isPlain = isUnchanged || row.status === 'pending';
            return (
              <Table.Tr
                key={row.key}
                style={isUnchanged ? { opacity: 0.45 } : undefined}
              >
                <Table.Td>
                  <Text size="sm" fw={500}>
                    {row.label}
                  </Text>
                </Table.Td>
                <Table.Td
                  style={{
                    backgroundColor: diffCellBackground(
                      isPlain || row.status === 'added' ? 'neutral' : 'before',
                    ),
                  }}
                >
                  <DiffValueContent value={row.before} />
                </Table.Td>
                <Table.Td style={{ textAlign: 'center' }}>
                  <ThemeIcon variant="light" color="gray" size="sm">
                    <IconArrowRight size={12} />
                  </ThemeIcon>
                </Table.Td>
                <Table.Td
                  style={{
                    backgroundColor: diffCellBackground(
                      isPlain || row.status === 'removed' ? 'neutral' : 'after',
                    ),
                  }}
                >
                  <DiffValueContent value={row.after} />
                </Table.Td>
                <Table.Td>
                  <StatusBadge status={row.status} />
                </Table.Td>
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>

      <Divider my="sm" />
      <Group justify="space-between" align="center">
        <Text size="xs" c="dimmed">
          {comparing
            ? `${unchangedCount} field${unchangedCount === 1 ? '' : 's'} unchanged`
            : 'Nothing to compare yet.'}
        </Text>
        <Text size="xs" c="dimmed">
          Metadata fields (id, timestamps, authors) are not shown.
        </Text>
      </Group>
    </Paper>
  );
}

interface ValidationPanelProps {
  liveValidation: LiveValidationResult | null;
  /** The last request failed, so nothing is known about the current values. */
  failed: boolean;
  /** The values changed since the result on screen was computed. */
  checking: boolean;
  /** A past version is on screen, and the result describes the form behind it. */
  notApplicable: boolean;
  onRetry: () => void;
  onNavigateRule: (ruleId: string) => void;
}

function ValidationPanel({
  liveValidation,
  failed,
  checking,
  notApplicable,
  onRetry,
  onNavigateRule,
}: ValidationPanelProps) {
  const ruleResults = liveValidation?.ruleResults ?? [];
  // Required, Unique and value checks aren't rules, and only appear as issues.
  const checkErrors = (liveValidation?.errors ?? []).filter((issue) => !issue.ruleId);
  const checkWarnings = (liveValidation?.warnings ?? []).filter((issue) => !issue.ruleId);
  const passingCount = ruleResults.filter((r) => r.pass).length;
  const failingCount =
    ruleResults.filter((r) => !r.pass && r.required).length + checkErrors.length;
  const warningCount =
    ruleResults.filter((r) => !r.pass && !r.required).length + checkWarnings.length;

  const header = (
    <Group justify="space-between" align="center" wrap="nowrap">
      <Group gap="xs" wrap="nowrap">
        <Text size="sm" fw={600} tt="uppercase" c="dimmed">
          Validation
        </Text>
        {checking && !notApplicable && <Loader size={12} color="gray" />}
      </Group>
      {!notApplicable && !failed && (
        <Group gap={4} wrap="nowrap">
          <Badge color="green" variant="light" size="xs">
            {passingCount}
          </Badge>
          {failingCount > 0 && (
            <Badge color="red" variant="light" size="xs">
              {failingCount}
            </Badge>
          )}
          {warningCount > 0 && (
            <Badge color="sunset" variant="light" size="xs">
              {warningCount}
            </Badge>
          )}
        </Group>
      )}
    </Group>
  );

  if (notApplicable) {
    return (
      <Stack gap="xs">
        {header}
        <Text size="xs" c="dimmed">
          Past versions aren&apos;t validated.
        </Text>
      </Stack>
    );
  }

  if (failed) {
    return (
      <Stack gap="xs">
        {header}
        <Text size="xs" c="red">
          Validation is unavailable, so the current values haven&apos;t been checked.
          Saving still checks them.
        </Text>
        <Button variant="light" size="compact-xs" onClick={onRetry} style={{ alignSelf: 'flex-start' }}>
          Try Again
        </Button>
      </Stack>
    );
  }

  if (
    liveValidation === null ||
    (ruleResults.length === 0 && checkErrors.length === 0 && checkWarnings.length === 0)
  ) {
    return (
      <Stack gap="xs">
        {header}
        <Text size="xs" c="dimmed">
          {liveValidation === null ? 'No validation running' : 'No rules active'}
        </Text>
      </Stack>
    );
  }

  return (
    <Stack gap="xs">
      {header}
      <Stack gap="xs">
        {[...checkErrors, ...checkWarnings].map((issue) => (
          <Paper
            key={`${issue.ruleName}:${issue.attributeId}:${issue.message}`}
            p={6}
            withBorder
            radius={0}
          >
            <Group align="center" gap={6} wrap="nowrap">
              {issue.required ? (
                <IconCircleX size={18} color="var(--mantine-color-red-6)" />
              ) : (
                <IconAlertTriangle size={18} color="var(--mantine-color-sunset-5)" />
              )}
              <Text size="sm" fw={500}>
                {issue.ruleName}
              </Text>
            </Group>
            {issue.message && (
              <Text size="xs" c="dimmed" mt={2} ml={22}>
                {issue.message}
              </Text>
            )}
          </Paper>
        ))}
        {ruleResults.map((rule) => {
            const icon = rule.status === 'error' ? (
              <IconAlertCircle
                size={18}
                color={`var(--mantine-color-${rule.required ? 'red-6' : 'sunset-5'})`}
              />
            ) : rule.pass ? (
              <IconCircleCheck
                size={18}
                color="var(--mantine-color-green-6)"
              />
            ) : rule.required ? (
              <IconCircleX size={18} color="var(--mantine-color-red-6)" />
            ) : (
              <IconAlertTriangle
                size={18}
                color="var(--mantine-color-sunset-5)"
              />
            );

            return (
              <Paper key={rule.ruleId} p={6} withBorder radius={0}>
                <Group
                  justify="space-between"
                  align="center"
                  wrap="nowrap"
                  gap={6}
                >
                  <Group
                    align="center"
                    gap={6}
                    wrap="nowrap"
                    style={{ flex: 1, minWidth: 0 }}
                  >
                    {icon}
                    <Text
                      size="sm"
                      fw={500}
                      truncate
                      style={{ cursor: 'pointer', flex: 1, minWidth: 0 }}
                      onClick={() => onNavigateRule(rule.ruleId)}
                    >
                      {rule.ruleName}
                    </Text>
                  </Group>
                  <Badge
                    size="xs"
                    variant="light"
                    color={rule.required ? 'red' : 'gray'}
                  >
                    {rule.required ? 'required' : 'optional'}
                  </Badge>
                </Group>
                {!rule.pass && rule.message && (
                  <Text size="xs" c="dimmed" mt={2} ml={22}>
                    {rule.message}
                  </Text>
                )}
              </Paper>
            );
          })}
      </Stack>
    </Stack>
  );
}

export default function WordEditorPage() {
  const { projectId, wordId } = useParams<{
    projectId: string;
    wordId: string;
  }>();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();

  const isNew = !wordId || wordId === 'new';
  // Back to the list as it was left, with its search and filters.
  const listPath = `/projects/${projectId}${(location.state as { listSearch?: string } | null)?.listSearch ?? ''}`;

  const [attributeValues, setAttributeValues] = useState<
    Record<string, unknown>
  >({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [fieldWarnings, setFieldWarnings] = useState<Record<string, string>>(
    {},
  );
  const [formDirty, setFormDirty] = useState(false);
  const [formInitialised, setFormInitialised] = useState(isNew);
  // Suppress per-field error/warning rendering on initial mount. Only show an
  // attribute's error/warning once the user has interacted with that field
  // (blur) or attempted to submit the form.
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [touchedFields, setTouchedFields] = useState<Record<string, boolean>>(
    {},
  );
  // Counts edits, so a finished save can tell whether the form has moved on from
  // what it submitted.
  const draftVersionRef = useRef(0);
  // The stored revision this draft started from, sent with a save so that someone
  // else's change in between is refused rather than overwritten. It only moves when
  // the draft takes in that revision: a refetch alone doesn't make the draft newer.
  const baseRevisionRef = useRef<number | undefined>(undefined);
  const formWordIdRef = useRef(wordId);
  const [saveConflict, setSaveConflict] = useState(false);
  const [resolvingConflict, setResolvingConflict] = useState(false);
  // A restore that succeeded, whose word couldn't be read back. The form isn't what's stored.
  const [unloadedRestore, setUnloadedRestore] = useState<WordRestoreResult | null>(null);
  const [retryingRestore, setRetryingRestore] = useState(false);
  const [derivativeIssues, setDerivativeIssues] = useState<DerivativeIssue[]>([]);

  const [liveValidation, setLiveValidation] =
    useState<LiveValidationResult | null>(null);
  const [validatedValues, setValidatedValues] = useState<Record<string, unknown> | null>(null);
  const [validationFailed, setValidationFailed] = useState(false);
  const [validationRetries, setValidationRetries] = useState(0);
  const liveValidationRequestIdRef = useRef<number>(0);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(
    null,
  );
  const [diffLeftId, setDiffLeftId] = useState<string | null>(null);
  const [diffRightId, setDiffRightId] = useState<string | null>(null);
  const [derivativesExpanded, setDerivativesExpanded] = useState(true);

  const {
    data: attributesData,
    isLoading: attributesLoading,
    refetch: refetchAttributes,
  } = useAttributes(projectId);

  const { data: derivativeTypesData, isError: derivativeTypesFailed } = useDerivativeTypes(projectId);

  const {
    data: wordData,
    isLoading: wordLoading,
    error: wordError,
    errorUpdatedAt: wordErrorUpdatedAt,
    refetch: refetchWord,
  } = useQuery({
    queryKey: ['word', projectId, wordId],
    queryFn: () => getWord(projectId!, wordId!),
    enabled: !!projectId && !!wordId && !isNew,
  });

  const {
    data: versionsData,
    isError: versionsFailed,
    hasNextPage: hasMoreVersions,
    isFetchingNextPage: loadingMoreVersions,
    fetchNextPage: fetchMoreVersions,
    refetch: refetchVersions,
  } = useInfiniteQuery({
    queryKey: ['word-versions', projectId, wordId],
    queryFn: ({ pageParam }) => getWordVersions(projectId!, wordId!, { cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: !!projectId && !!wordId && !isNew,
  });

  const {
    data: viewedVersion,
    isError: viewedVersionFailed,
    refetch: refetchViewedVersion,
  } = useQuery({
    queryKey: ['word-version', projectId, wordId, selectedVersionId],
    queryFn: () => getWordVersion(projectId!, wordId!, selectedVersionId!),
    enabled: !!projectId && !!wordId && !!selectedVersionId && !isNew,
  });

  const { data: diffLeft } = useQuery({
    queryKey: ['word-version', projectId, wordId, diffLeftId],
    queryFn: () => getWordVersion(projectId!, wordId!, diffLeftId!),
    enabled: !!diffLeftId && !!projectId && !!wordId,
  });

  const { data: diffRight } = useQuery({
    queryKey: ['word-version', projectId, wordId, diffRightId],
    queryFn: () => getWordVersion(projectId!, wordId!, diffRightId!),
    enabled: !!diffRightId && !!projectId && !!wordId,
  });

  const attributes = useMemo(() => attributesData?.items ?? [], [attributesData]);
  const derivativeTypes = derivativeTypesData?.items ?? [];
  const versions = useMemo(
    () => versionsData?.pages.flatMap((page) => page.items) ?? [],
    [versionsData],
  );

  // The form belongs to one word. Creating a word keeps its form, as the draft
  // simply carries on; moving to any other word starts over.
  useEffect(() => {
    if (formWordIdRef.current === wordId) return;
    formWordIdRef.current = wordId;
    draftVersionRef.current += 1;
    baseRevisionRef.current = undefined;
    setAttributeValues({});
    setFormDirty(false);
    setFormInitialised(!wordId || wordId === 'new');
    setFieldErrors({});
    setFieldWarnings({});
    setHasAttemptedSubmit(false);
    setTouchedFields({});
    setSaveConflict(false);
    setUnloadedRestore(null);
    setDerivativeIssues([]);
    setLiveValidation(null);
    setSelectedVersionId(null);
    setDiffLeftId(null);
    setDiffRightId(null);
  }, [wordId]);

  useEffect(() => {
    if (wordData && !formDirty) {
      setAttributeValues(wordData.attributeValues ?? {});
      baseRevisionRef.current = wordData.revision;
      setFormInitialised(true);
    }
  }, [wordData, formDirty]);

  // A failed refresh says nothing about the word on screen, and whatever is being
  // typed into it matters more. Only a word that never loaded blocks the page.
  useEffect(() => {
    if (wordError && wordData) {
      notifications.show({
        id: 'word-refresh-failed',
        title: 'Could not refresh this word',
        message: getApiErrorMessage(
          wordError,
          'You can keep editing, but what you see may be out of date.',
        ),
        color: 'red',
      });
    }
  }, [wordErrorUpdatedAt]);

  // Live validation: debounce 300ms, cancel previous request via AbortController,
  // and discard stale responses via a monotonic request counter.
  useEffect(() => {
    if (!projectId || !formInitialised || !attributesData) {
      return;
    }

    const controller = new AbortController();
    liveValidationRequestIdRef.current += 1;
    const requestId = liveValidationRequestIdRef.current;

    const timer = window.setTimeout(() => {
      validateWordLive(
        projectId,
        {
          attributeValues,
          ...(isNew ? {} : { excludeWordId: wordId }),
        },
        controller.signal,
      )
        .then((result) => {
          if (requestId === liveValidationRequestIdRef.current) {
            setLiveValidation(result);
            setValidatedValues(attributeValues);
            setValidationFailed(false);
          }
        })
        .catch(() => {
          if (controller.signal.aborted || requestId !== liveValidationRequestIdRef.current) {
            return;
          }
          // An old result would read as a verdict on values it never saw.
          setLiveValidation(null);
          setValidationFailed(true);
        });
    }, 300);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [projectId, wordId, isNew, attributeValues, formInitialised, attributesData, validationRetries]);

  // Build a lookup from attribute id → identifier so we can map server
  // attribute-level errors back to our form's identifier-keyed field state.
  const attributeIdToIdentifier = useMemo(() => {
    const map = new Map<string, string>();
    for (const attr of attributes) {
      map.set(attr.id, attr.identifier);
    }
    return map;
  }, [attributes]);

  // Derived displayed errors/warnings per attribute identifier. Live
  // validation is the primary source while editing; post-save field state
  // supplements it on failure.
  const displayedErrors = useMemo<Record<string, string>>(() => {
    const live = issuesToFieldMap(
      liveValidation?.errors ?? [],
      attributeIdToIdentifier,
      'Validation failed',
    ).fields;
    return { ...fieldErrors, ...live };
  }, [liveValidation, fieldErrors, attributeIdToIdentifier]);

  const displayedWarnings = useMemo<Record<string, string>>(() => {
    const live = issuesToFieldMap(
      liveValidation?.warnings ?? [],
      attributeIdToIdentifier,
      'Warning',
    ).fields;
    return { ...fieldWarnings, ...live };
  }, [liveValidation, fieldWarnings, attributeIdToIdentifier]);

  const primaryAttribute = attributes.length > 0 ? attributes[0] : null;
  const titleValue = primaryAttribute
    ? attributeValues[primaryAttribute.identifier]
    : null;
  const pageTitle = isNew
    ? 'New Word'
    : titleValue
      ? String(titleValue)
      : 'Edit Word';

  const handleFieldChange = useCallback(
    (identifier: string, value: unknown) => {
      draftVersionRef.current += 1;
      setAttributeValues((prev) => ({ ...prev, [identifier]: value }));
      setFormDirty(true);
      // These came from a save of an earlier draft. Changing one field can settle
      // an error shown on another, and live validation speaks for the new draft.
      setFieldErrors((prev) => (Object.keys(prev).length > 0 ? {} : prev));
      setFieldWarnings((prev) => (Object.keys(prev).length > 0 ? {} : prev));
    },
    [],
  );

  // Field blur handler: marks a field as touched so its errors/warnings
  // begin to display in the UI.
  const handleFieldBlur = useCallback((identifier: string) => {
    setTouchedFields((prev) => {
      if (prev[identifier]) return prev;
      return { ...prev, [identifier]: true };
    });
  }, []);

  // Only show per-field errors/warnings for fields the user has interacted
  // with, or after an attempted submit. Live validation still runs in the
  // background and populates the validation panel unconditionally.
  const visibleFieldErrors = useMemo<Record<string, string>>(() => {
    if (hasAttemptedSubmit) return displayedErrors;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(displayedErrors)) {
      if (touchedFields[key]) out[key] = value;
    }
    return out;
  }, [displayedErrors, touchedFields, hasAttemptedSubmit]);

  const visibleFieldWarnings = useMemo<Record<string, string>>(() => {
    if (hasAttemptedSubmit) return displayedWarnings;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(displayedWarnings)) {
      if (touchedFields[key]) out[key] = value;
    }
    return out;
  }, [displayedWarnings, touchedFields, hasAttemptedSubmit]);

  // Set just before a navigation the page makes itself, as the word is saved or gone.
  const leavingRef = useRef(false);

  const saveMutation = useMutation({
    mutationFn: ({ values }: { values: Record<string, unknown>; draftVersion: number }) => {
      if (isNew) {
        return createWord(projectId!, { attributeValues: values });
      }
      return updateWord(projectId!, wordId!, {
        attributeValues: values,
        expectedRevision: baseRevisionRef.current,
      });
    },
    onMutate: () =>
      // A read already on its way predates this save and mustn't land after it.
      queryClient.cancelQueries({ queryKey: ['word', projectId, wordId] }),
    onSuccess: async (saved, { draftVersion }) => {
      const { derivativeIssues: issues, validation, ...word } = saved;
      const wordKey = ['word', projectId, word.id];

      // Read while the save was out: older than the response in hand.
      await queryClient.cancelQueries({ queryKey: wordKey });

      // The cache takes the saved word before the form is told it's clean, so the
      // form never sees the values from before the save.
      queryClient.setQueryData<Word>(wordKey, (previous) => ({ ...previous, ...word }));
      baseRevisionRef.current = word.revision;

      setSaveConflict(false);
      setDerivativeIssues(issues ?? []);

      // Anything typed since the request left stays in the form, unsaved.
      const hasNewerEdits = draftVersionRef.current !== draftVersion;
      if (!hasNewerEdits) {
        setFormDirty(false);
        setFieldErrors({});
        setFieldWarnings(
          issuesToFieldMap(validation?.warnings ?? [], attributeIdToIdentifier, 'Warning').fields,
        );
      }

      notifications.show({
        title: isNew ? 'Word Created' : 'Word Saved',
        message: hasNewerEdits
          ? "Saved. What you've typed since then isn't saved yet."
          : isNew
            ? 'Word created successfully.'
            : 'Changes saved successfully.',
        color: 'green',
        icon: <IconCheck size={16} />,
      });

      void invalidateWordLists(queryClient, projectId!);
      // Fills in what a save's response leaves out, such as relations.
      void queryClient.invalidateQueries({ queryKey: wordKey });
      void queryClient.invalidateQueries({ queryKey: ['word-versions', projectId, word.id] });

      if (isNew) {
        formWordIdRef.current = word.id;
        leavingRef.current = true;
        navigate(`/projects/${projectId}/words/${word.id}`, {
          replace: true,
          state: location.state,
        });
      }
    },
    onError: (err: unknown, { draftVersion }) => {
      // A 401 has already opened the sign-in dialog, and the draft is still here.
      if (getApiErrorStatus(err) === 401) return;
      if (getApiErrorCode(err) === 'WORD_CHANGED') {
        setSaveConflict(true);
        notifications.show({
          title: 'Not saved',
          message: getApiErrorMessage(err, 'This word was changed by someone else.'),
          color: 'red',
          icon: <IconAlertCircle size={16} />,
        });
        return;
      }

      const { errors, warnings } = responseIssues(err);
      if (!Array.isArray(errors)) {
        notifications.show({
          title: 'Error',
          message: getApiErrorMessage(err, 'Failed to save word. Please try again.'),
          color: 'red',
        });
        return;
      }

      const mapped = issuesToFieldMap(errors, attributeIdToIdentifier, 'Validation failed');
      // Field errors describe the submitted draft, and may not fit one edited since.
      if (draftVersionRef.current === draftVersion) {
        setFieldErrors(mapped.fields);
        setFieldWarnings(
          issuesToFieldMap(warnings ?? [], attributeIdToIdentifier, 'Warning').fields,
        );
      }
      const notes = [
        ...(Object.keys(mapped.fields).length > 0 ? ['Please fix the highlighted fields.'] : []),
        ...mapped.unattributed,
      ];
      notifications.show({
        title: 'Validation Error',
        message: notes.join(' ') || 'The word did not pass validation.',
        color: 'sunset',
        icon: <IconAlertCircle size={16} />,
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteWord(projectId!, wordId!),
    onSuccess: () => {
      notifications.show({
        title: 'Deleted',
        message: 'Word deleted successfully.',
        color: 'green',
        icon: <IconCheck size={16} />,
      });
      void invalidateWordLists(queryClient, projectId!);
      leavingRef.current = true;
      navigate(listPath, { replace: true });
      queryClient.removeQueries({ queryKey: ['word', projectId, wordId] });
    },
    onError: (err) => {
      notifications.show({
        title: 'Error',
        message: getApiErrorMessage(err, 'Failed to delete word.'),
        color: 'red',
      });
    },
  });

  // What a restore couldn't bring back, in the names the user knows.
  const describeDroppedValue = ({ key, reason }: WordRestoreResult['droppedValues'][number]) => {
    const name = key.startsWith('derivative:')
      ? derivativeTypes.find((dt) => dt.id === key.slice('derivative:'.length))?.name ?? 'A derivative'
      : attributes.find((attr) => attr.id === key || attr.identifier === key)?.name ?? key;
    return `${name}: ${reason}`;
  };

  // The restored word is in the cache before the form lets go of its draft, so the form
  // goes straight to it. Fields are disabled until then. If it can't be read, the form
  // still holds the old values, which mustn't pass for the stored ones.
  const finishRestore = async (result: WordRestoreResult) => {
    const { isError } = await refetchWord();
    if (isError) {
      setUnloadedRestore(result);
      return;
    }
    setUnloadedRestore(null);
    draftVersionRef.current += 1;
    setSelectedVersionId(null);
    setFormDirty(false);
    setSaveConflict(false);
    setFieldErrors({});
    setFieldWarnings({});
    setDerivativeIssues(result.derivativeIssues ?? []);

    notifications.show({
      title: 'Restored',
      message: 'Word restored to selected version.',
      color: 'green',
      icon: <IconRestore size={16} />,
    });
    if (result.droppedValues?.length > 0) {
      notifications.show({
        title: 'Some values could not be restored',
        message: result.droppedValues.map(describeDroppedValue).join(' '),
        color: 'sunset',
        icon: <IconAlertTriangle size={16} />,
        autoClose: false,
      });
    }
    void refetchVersions();
    void invalidateWordLists(queryClient, projectId!);
  };

  // Restore version mutation
  const restoreMutation = useMutation({
    mutationFn: (versionId: string) =>
      restoreWordVersion(projectId!, wordId!, versionId),
    onSuccess: finishRestore,
    onError: (err) => {
      const rules = refusedRules(err);
      notifications.show({
        title: 'Could not restore this version',
        message: rules
          ? `It doesn't pass today's validation. ${rules}`
          : getApiErrorMessage(err, 'Failed to restore version.'),
        color: 'red',
        autoClose: false,
      });
    },
  });

  // Whether what's being typed differs from what's stored. Typing a change and
  // taking it back again leaves nothing to save.
  const hasUnsavedEdits = useMemo(() => {
    if (!formDirty || (!isNew && !wordData)) return false;
    return attributes.some(
      (attr) =>
        !sameStoredValue(attributeValues[attr.identifier], wordData?.attributeValues?.[attr.identifier]),
    );
  }, [isNew, formDirty, wordData, attributes, attributeValues]);
  const hasChanges = isNew || hasUnsavedEdits;

  // The one test for saving, shared by the button and the shortcut. Until the word
  // and its attributes are here the form is empty, and a save would blank the word.
  const formReady = formInitialised && !!attributesData && (isNew || !!wordData);
  const viewingHistory = !!selectedVersionId;
  const canSave =
    formReady &&
    hasChanges &&
    !viewingHistory &&
    !saveConflict &&
    !saveMutation.isPending &&
    !restoreMutation.isPending &&
    !unloadedRestore;

  // Central save handler that also flags the "attempted submit" state so
  // per-field errors begin to render on failure.
  const handleSave = useCallback(() => {
    if (!canSave) return;
    setHasAttemptedSubmit(true);
    saveMutation.mutate({ values: attributeValues, draftVersion: draftVersionRef.current });
  }, [canSave, saveMutation, attributeValues]);

  // Keyboard shortcut: Cmd+S / Ctrl+S saves the word. The physical key stands in
  // for layouts whose S key doesn't type a Latin letter, such as Cyrillic ones.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.metaKey && !e.ctrlKey) return;
      const typesLatinLetter = /^[a-z]$/i.test(e.key);
      if (typesLatinLetter ? e.key.toLowerCase() === 's' : e.code === 'KeyS') {
        e.preventDefault();
        if (!e.repeat) handleSave();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [handleSave]);

  // Leaving with unsaved edits asks first: reload and tab close through the browser,
  // links and the browser's Back through the router.
  useEffect(() => {
    if (!hasUnsavedEdits) return undefined;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasUnsavedEdits]);

  const shouldBlockLeaving = useCallback<BlockerFunction>(
    ({ currentLocation, nextLocation }) =>
      hasUnsavedEdits &&
      !leavingRef.current &&
      currentLocation.pathname !== nextLocation.pathname,
    [hasUnsavedEdits],
  );
  const leaveBlocker = useBlocker(shouldBlockLeaving);

  useEffect(() => {
    leavingRef.current = false;
  }, [location.key]);

  useEffect(() => {
    if (leaveBlocker.state !== 'blocked') return;
    let leaving = false;
    modals.openConfirmModal({
      title: 'Discard unsaved changes?',
      centered: true,
      children: (
        <Text size="sm">Your edits to this word have not been saved.</Text>
      ),
      labels: { confirm: 'Discard', cancel: 'Keep Editing' },
      confirmProps: { color: 'red' },
      onConfirm: () => {
        leaving = true;
        leaveBlocker.proceed();
      },
      onClose: () => {
        if (!leaving) leaveBlocker.reset();
      },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaveBlocker.state]);

  // Someone else saved this word first. The draft is safe, and the choice is theirs.
  const handleLoadLatest = async () => {
    setResolvingConflict(true);
    const { isError } = await refetchWord();
    setResolvingConflict(false);
    if (isError) return;
    draftVersionRef.current += 1;
    setSaveConflict(false);
    setFormDirty(false);
    setFieldErrors({});
    setFieldWarnings({});
  };

  const handleOverwrite = async () => {
    // What was on screen when this was asked for, as one: whatever is typed during the
    // refresh below is a newer draft, which the save's result must leave alone.
    const submitted = { values: attributeValues, draftVersion: draftVersionRef.current };
    setResolvingConflict(true);
    const { data, isError } = await refetchWord();
    setResolvingConflict(false);
    if (isError || !data) return;
    baseRevisionRef.current = data.revision;
    setSaveConflict(false);
    setHasAttemptedSubmit(true);
    saveMutation.mutate(submitted);
  };

  const handleDelete = () => {
    modals.openConfirmModal({
      title: 'Delete Word',
      centered: true,
      children: (
        <Text size="sm">
          Are you sure you want to delete this word? It will disappear from the
          project, and the app has no way to bring it back.
        </Text>
      ),
      labels: { confirm: 'Delete', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: () => deleteMutation.mutate(),
    });
  };

  const handleRestore = (versionId: string) => {
    modals.openConfirmModal({
      title: 'Restore Version',
      centered: true,
      children: (
        <Stack gap="xs">
          <Text size="sm">
            Restore the word to this version? A new version will be created with
            the restored state.
          </Text>
          {formDirty && (
            <Text size="sm" c="red">
              Your unsaved edits will be discarded.
            </Text>
          )}
        </Stack>
      ),
      labels: { confirm: 'Restore', cancel: 'Cancel' },
      confirmProps: { color: 'blue' },
      onConfirm: () => restoreMutation.mutate(versionId),
    });
  };

  // Right-click toggle for version comparison. First right-click marks "A",
  // second marks "B" and the diff appears. Right-clicking a selected card
  // clears that slot (promoting B → A if A is cleared). Right-clicking a
  // fresh card while both slots are filled restarts with the new card as A.
  const handleDiffToggle = (versionId: string) => {
    if (diffLeftId === versionId) {
      setDiffLeftId(diffRightId);
      setDiffRightId(null);
    } else if (diffRightId === versionId) {
      setDiffRightId(null);
    } else if (!diffLeftId) {
      setDiffLeftId(versionId);
    } else if (!diffRightId) {
      setDiffRightId(versionId);
    } else {
      setDiffLeftId(versionId);
      setDiffRightId(null);
    }
  };

  // The server also recomputes dependent derivatives and records a version.
  const handleDerivativeUpdate = useCallback(
    async (issues: DerivativeIssue[]) => {
      setDerivativeIssues(issues);
      void invalidateWordLists(queryClient, projectId!);
      await Promise.all([refetchWord(), refetchVersions()]);
    },
    [queryClient, projectId, refetchWord, refetchVersions],
  );

  const isLoadingPage = attributesLoading || (!isNew && wordLoading);

  if (isLoadingPage) {
    return (
      <Center py="xl">
        <Loader size="lg" color="atlantis" />
      </Center>
    );
  }

  if (!attributesData) {
    return (
      <Alert
        color="red"
        icon={<IconAlertCircle size={16} />}
        title="Error loading attributes"
      >
        Failed to load this project&apos;s attributes.
        <Group gap="xs" mt="sm">
          <Button variant="light" size="xs" onClick={() => refetchAttributes()}>
            Try Again
          </Button>
          <Button variant="light" size="xs" onClick={() => navigate(listPath)}>
            Back to Words
          </Button>
        </Group>
      </Alert>
    );
  }

  if (!isNew && wordError && !wordData) {
    return (
      <Stack gap="sm">
        <LoadErrorAlert
          title="Error loading word"
          error={wordError}
          fallback="Failed to load the word. It may have been deleted."
          onRetry={() => refetchWord()}
        />
        <Button
          variant="light"
          size="xs"
          onClick={() => navigate(listPath)}
          style={{ alignSelf: 'flex-start' }}
        >
          Back to Words
        </Button>
      </Stack>
    );
  }

  const viewingVersion = viewingHistory && viewedVersion;
  const displayValues = viewingVersion
    ? snapshotValues(viewedVersion.snapshot, attributes)
    : attributeValues;

  const derivativeTypeName = (id: string) =>
    derivativeTypes.find((dt) => dt.id === id)?.name ??
    (derivativeTypesFailed ? 'Name unavailable' : DELETED_TYPE_LABEL);

  // Live rows name their type. A version's rows are its own record of the time, so
  // they don't depend on the type still existing or the word still qualifying for it.
  const derivativeOrder = new Map(derivativeTypes.map((dt, index) => [dt.id, index]));
  const derivativeRows = viewingVersion
    ? [...(viewedVersion.snapshot.derivatives ?? [])]
        .sort(
          (a, b) =>
            (derivativeOrder.get(a.derivativeTypeId) ?? Infinity) -
            (derivativeOrder.get(b.derivativeTypeId) ?? Infinity),
        )
        .map((d) => ({
          id: d.derivativeTypeId,
          name: derivativeTypeName(d.derivativeTypeId),
          notApplicable: d.applicable === false,
          value: {
            derivativeTypeId: d.derivativeTypeId,
            value: d.value,
            isUserModified: d.userModified ?? false,
            suggestedValue: null,
          } as DerivativeValue,
        }))
    : (wordData?.derivatives ?? []).map((d) => ({
        id: d.derivativeTypeId,
        name: d.name ?? derivativeTypeName(d.derivativeTypeId),
        notApplicable: false,
        value: d,
      }));
  const hiddenOverrides = viewingHistory ? [] : wordData?.inapplicableOverrides ?? [];
  const visibleDerivativeIssues = viewingHistory ? [] : derivativeIssues;
  const derivativeCount = derivativeRows.length + hiddenOverrides.length;

  return (
    <>
      <Stack gap="md">
        <Group justify="space-between" align="center">
          <Group gap="sm">
            <ActionIcon
              variant="subtle"
              size="lg"
              onClick={() => navigate(listPath)}
            >
              <IconArrowLeft size={20} />
            </ActionIcon>
            <Title order={2}>{pageTitle}</Title>
            {viewingVersion && (
              <Badge color="orange" variant="light" size="lg">
                Viewing v{viewedVersion.versionNumber}
              </Badge>
            )}
          </Group>
        </Group>

        {/* Someone else saved first */}
        {saveConflict && (
          <Alert
            color="red"
            icon={<IconAlertTriangle size={16} />}
            title="This word was changed by someone else"
          >
            <Text size="sm">
              Your edits are still here, but they were not saved. Saving them now
              would replace the other change.
            </Text>
            <Group mt="xs" gap="xs">
              <Button size="xs" variant="light" onClick={handleLoadLatest} disabled={resolvingConflict}>
                Discard My Edits and Load Latest
              </Button>
              <Button size="xs" variant="light" color="red" onClick={handleOverwrite} disabled={resolvingConflict}>
                Save Mine Over Theirs
              </Button>
            </Group>
          </Alert>
        )}

        {unloadedRestore && (
          <Alert
            color="red"
            icon={<IconAlertCircle size={16} />}
            title="Restored, but the word could not be loaded"
          >
            <Text size="sm">
              The version was restored. This page can&apos;t show the result yet, so editing
              is off until it loads.
            </Text>
            <Group mt="xs" gap="xs">
              <Button
                size="xs"
                variant="light"
                loading={retryingRestore}
                onClick={async () => {
                  setRetryingRestore(true);
                  await finishRestore(unloadedRestore);
                  setRetryingRestore(false);
                }}
              >
                Try Again
              </Button>
            </Group>
          </Alert>
        )}

        {/* A version that hasn't arrived, or won't */}
        {viewingHistory && !viewedVersion && (
          <Alert
            color={viewedVersionFailed ? 'red' : 'orange'}
            icon={viewedVersionFailed ? <IconAlertCircle size={16} /> : <IconClock size={16} />}
            title={viewedVersionFailed ? 'Could not load this version' : 'Loading version...'}
          >
            <Text size="sm">The fields below show the current word, not that version.</Text>
            <Group mt="xs" gap="xs">
              {viewedVersionFailed && (
                <Button size="xs" variant="light" onClick={() => refetchViewedVersion()}>
                  Try Again
                </Button>
              )}
              <Button size="xs" variant="subtle" onClick={() => setSelectedVersionId(null)}>
                Back to Current
              </Button>
            </Group>
          </Alert>
        )}

        {/* Version viewing banner */}
        {viewingVersion && (
          <Alert
            color="orange"
            icon={<IconClock size={16} />}
            title={`Viewing version ${viewedVersion.versionNumber}`}
            withCloseButton
            onClose={() => setSelectedVersionId(null)}
          >
            <Text size="sm">
              {changeTypeLabel(viewedVersion.changeType)} by {viewedVersion.userName ?? 'Unknown user'} on{' '}
              {formatDateTime(viewedVersion.createdAt)}
            </Text>
            <Group mt="xs" gap="xs">
              <Button
                size="xs"
                color="blue"
                leftSection={<IconRestore size={14} />}
                onClick={() => handleRestore(viewedVersion.id)}
                loading={restoreMutation.isPending}
              >
                Restore This Version
              </Button>
              <Button
                size="xs"
                variant="subtle"
                onClick={() => setSelectedVersionId(null)}
              >
                Back to Current
              </Button>
            </Group>
          </Alert>
        )}

        <Grid gutter="md">
          <Grid.Col span={{ base: 12, md: 8 }}>
            <Stack gap="md">
              <Paper p="lg" withBorder radius="sm">
                <Stack gap="md">
                  <Text size="lg" fw={600}>
                    Attributes
                  </Text>
                  {attributes.length === 0 ? (
                    <Text size="sm" c="dimmed">
                      No attributes configured for this project. Add attributes
                      in project settings.
                    </Text>
                  ) : (
                    attributes.map((attr) => (
                      <AttributeField
                        key={attr.id}
                        attribute={attr}
                        value={displayValues[attr.identifier]}
                        onChange={handleFieldChange}
                        onBlur={handleFieldBlur}
                        error={viewingHistory ? undefined : visibleFieldErrors[attr.identifier]}
                        warning={viewingHistory ? undefined : visibleFieldWarnings[attr.identifier]}
                        disabled={viewingHistory || restoreMutation.isPending || !!unloadedRestore}
                      />
                    ))
                  )}
                </Stack>
              </Paper>
            </Stack>
          </Grid.Col>

          <Grid.Col span={{ base: 12, md: 4 }}>
            <Box style={{ position: 'sticky', top: 16 }}>
              <Stack gap="md">
                <Paper p="md" withBorder radius="sm">
                  <ValidationPanel
                    liveValidation={liveValidation}
                    failed={validationFailed}
                    checking={!validationFailed && validatedValues !== attributeValues}
                    notApplicable={viewingHistory}
                    onRetry={() => setValidationRetries((n) => n + 1)}
                    onNavigateRule={(ruleId) =>
                      navigate(`/projects/${projectId}/rules/${ruleId}/editor`)
                    }
                  />
                </Paper>

                {!isNew && (
                  <Paper p="md" withBorder radius="sm">
                    {derivativeCount === 0 && visibleDerivativeIssues.length === 0 ? (
                      <Stack gap="xs">
                        <Text size="sm" fw={600} tt="uppercase" c="dimmed">
                          Derivatives
                        </Text>
                        <Text size="xs" c="dimmed">
                          No derivatives for this word
                        </Text>
                      </Stack>
                    ) : (
                      <Stack gap="sm">
                        <Group
                          justify="space-between"
                          align="center"
                          style={{ cursor: 'pointer' }}
                          onClick={() => setDerivativesExpanded((v) => !v)}
                          wrap="nowrap"
                        >
                          <Group gap="xs" wrap="nowrap">
                            <Text size="sm" fw={600} tt="uppercase" c="dimmed">
                              Derivatives
                            </Text>
                            <Badge size="xs" variant="light" color="gray">
                              {derivativeCount}
                            </Badge>
                          </Group>
                          <ActionIcon variant="subtle" size="sm">
                            {derivativesExpanded ? (
                              <IconChevronDown size={16} />
                            ) : (
                              <IconChevronRight size={16} />
                            )}
                          </ActionIcon>
                        </Group>
                        {visibleDerivativeIssues.length > 0 && (
                          <Alert
                            color="sunset"
                            icon={<IconAlertTriangle size={16} />}
                            title="Some derivatives need attention"
                            p="xs"
                          >
                            <Stack gap={4}>
                              {visibleDerivativeIssues.map((issue) => (
                                <Text key={`${issue.derivativeTypeId}:${issue.stage}`} size="xs">
                                  {derivativeTypes.find((dt) => dt.id === issue.derivativeTypeId)?.name ?? issue.identifier}: {issue.error}
                                </Text>
                              ))}
                            </Stack>
                          </Alert>
                        )}
                        <Collapse in={derivativesExpanded}>
                          <Stack gap="sm">
                            {derivativeRows.map((row) => (
                              <DerivativeRow
                                key={row.id}
                                derivativeTypeId={row.id}
                                name={row.name}
                                derivativeValue={row.value}
                                projectId={projectId!}
                                wordId={wordId!}
                                onUpdate={handleDerivativeUpdate}
                                readOnly={viewingHistory || !!unloadedRestore}
                                notApplicable={row.notApplicable}
                              />
                            ))}
                            {hiddenOverrides.length > 0 && (
                              <>
                                <Text size="xs" c="dimmed">
                                  Saved by hand, but hidden because this word doesn&apos;t
                                  qualify for these types right now. They come back when it does.
                                </Text>
                                {hiddenOverrides.map((override) => (
                                  <DerivativeRow
                                    key={override.derivativeTypeId}
                                    derivativeTypeId={override.derivativeTypeId}
                                    name={override.name}
                                    derivativeValue={{
                                      derivativeTypeId: override.derivativeTypeId,
                                      value: override.value,
                                      isUserModified: true,
                                    }}
                                    projectId={projectId!}
                                    wordId={wordId!}
                                    onUpdate={handleDerivativeUpdate}
                                    notApplicable
                                  />
                                ))}
                              </>
                            )}
                          </Stack>
                        </Collapse>
                      </Stack>
                    )}
                  </Paper>
                )}
              </Stack>
            </Box>
          </Grid.Col>
        </Grid>

        {!isNew && (
          <Box>
            {/* Toggle bar — always visible. Padding matches the sticky save
             * bar below so the two rows read as a consistent footer pair. */}
            <Group
              justify="space-between"
              px="md"
              py="sm"
              style={{ cursor: 'pointer' }}
              onClick={() => setHistoryOpen((v) => !v)}
            >
              <Group gap="xs">
                <IconHistory size={16} color="var(--mantine-color-dimmed)" />
                <Text size="sm" fw={600} c="dimmed">
                  Version History{versions.length > 0 ? ` (${versions.length}${hasMoreVersions ? '+' : ''})` : ''}
                </Text>
                {historyOpen ? (
                  <IconChevronDown size={14} color="var(--mantine-color-dimmed)" />
                ) : (
                  <IconChevronRight size={14} color="var(--mantine-color-dimmed)" />
                )}
              </Group>
            </Group>

            <Collapse in={historyOpen}>
              <Box px="md" pb="md">
                <VersionHistoryPanel
                  versions={versions}
                  selectedVersionId={selectedVersionId}
                  onSelectVersion={setSelectedVersionId}
                  onRestore={handleRestore}
                  restoring={restoreMutation.isPending}
                  restoreDisabled={saveMutation.isPending}
                  failed={versionsFailed}
                  onRetry={() => refetchVersions()}
                  hasMore={!!hasMoreVersions}
                  loadingMore={loadingMoreVersions}
                  onLoadMore={() => fetchMoreVersions()}
                  diffLeftId={diffLeftId}
                  diffRightId={diffRightId}
                  onDiffToggle={handleDiffToggle}
                  diffLeft={diffLeft ?? null}
                  diffRight={diffRight ?? null}
                  attributes={attributes}
                  derivativeTypes={derivativeTypes}
                />
              </Box>
            </Collapse>
          </Box>
        )}

        {/* Sticky save bar — horizontal bounds match the content above so
         * the top border aligns with the rest of the page. Vertical negative
         * margin keeps the bar flush with the AppShell.Main bottom padding. */}
        <Box
          style={{
            position: 'sticky',
            bottom: 0,
            zIndex: 10,
            backgroundColor: 'var(--mantine-color-body)',
            borderTop: '1px solid var(--mantine-color-default-border)',
            marginBottom: 'calc(var(--mantine-spacing-md) * -1)',
            padding: 'var(--mantine-spacing-sm) 0',
            backdropFilter: 'blur(6px)',
          }}
        >
          <Group justify="flex-end" gap="xs">
            {!isNew && hasChanges && (
              <Text size="xs" c="dimmed">
                Unsaved changes
              </Text>
            )}
            {!isNew && (
              <Button
                variant="light"
                color="red"
                leftSection={<IconTrash size={16} />}
                onClick={handleDelete}
                loading={deleteMutation.isPending}
              >
                Delete
              </Button>
            )}
            <Button
              leftSection={<IconDeviceFloppy size={16} />}
              onClick={handleSave}
              loading={saveMutation.isPending}
              disabled={!canSave}
            >
              {isNew ? 'Create' : 'Save'}
            </Button>
          </Group>
        </Box>
      </Stack>
    </>
  );
}

interface VersionHistoryPanelProps {
  versions: WordVersionSummary[];
  selectedVersionId: string | null;
  onSelectVersion: (id: string | null) => void;
  onRestore: (id: string) => void;
  restoring: boolean;
  restoreDisabled: boolean;
  failed: boolean;
  onRetry: () => void;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  diffLeftId: string | null;
  diffRightId: string | null;
  onDiffToggle: (id: string) => void;
  diffLeft: WordVersion | null;
  diffRight: WordVersion | null;
  attributes: Attribute[];
  derivativeTypes: DerivativeType[];
}

function VersionHistoryPanel({
  versions,
  selectedVersionId,
  onSelectVersion,
  onRestore,
  restoring,
  restoreDisabled,
  failed,
  onRetry,
  hasMore,
  loadingMore,
  onLoadMore,
  diffLeftId,
  diffRightId,
  onDiffToggle,
  diffLeft,
  diffRight,
  attributes,
  derivativeTypes,
}: VersionHistoryPanelProps) {
  const failure = failed && (
    <Group gap="xs" justify="center" py="sm">
      <Text size="sm" c="red">
        Could not load the version history.
      </Text>
      <Button variant="light" size="compact-xs" onClick={onRetry}>
        Try Again
      </Button>
    </Group>
  );

  if (versions.length === 0) {
    return (
      failure || (
        <Text size="sm" c="dimmed" ta="center" py="sm">
          No version history available yet.
        </Text>
      )
    );
  }

  const diffActive = !!diffLeftId || !!diffRightId;
  const diffComplete = !!diffLeftId && !!diffRightId;

  const hintText = diffComplete
    ? 'Comparison shown below. Right-click a version to change the selection.'
    : diffActive
      ? 'Right-click another version to complete the comparison.'
      : 'Right-click any two versions to compare them below.';

  return (
    <Stack gap="sm">
      <Text size="xs" c="dimmed">
        {hintText}
      </Text>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
          gap: 8,
        }}
      >
        {versions.map((version) => {
          const isSelected = selectedVersionId === version.id;
          const isDiffSelected =
            diffLeftId === version.id || diffRightId === version.id;

          return (
            <Paper
              key={version.id}
              p="xs"
              withBorder
              onContextMenu={(e) => {
                e.preventDefault();
                onDiffToggle(version.id);
              }}
              style={{
                borderColor: isDiffSelected
                  ? 'var(--mantine-color-sunset-4)'
                  : isSelected
                    ? 'var(--mantine-color-atlantis-4)'
                    : undefined,
              }}
            >
              <Group justify="space-between" mb={4}>
                <Group gap={6}>
                  <Text size="xs" fw={700} c="dark.0">
                    v{version.versionNumber}
                  </Text>
                  <Badge
                    size="xs"
                    color={changeTypeBadgeColor(version.changeType)}
                    variant="filled"
                  >
                    {changeTypeLabel(version.changeType)}
                  </Badge>
                  {isDiffSelected && (
                    <Badge size="xs" color="sunset" variant="light">
                      {diffLeftId === version.id ? 'A' : 'B'}
                    </Badge>
                  )}
                </Group>
              </Group>
              <Text size="xs" c="dimmed">
                {version.userName ?? 'Unknown user'} · {formatDateTime(version.createdAt)}
              </Text>
              <Group gap={6} mt={6}>
                <Button
                  variant={isSelected ? 'filled' : 'default'}
                  size="compact-xs"
                  onClick={() =>
                    onSelectVersion(isSelected ? null : version.id)
                  }
                >
                  {isSelected ? 'Viewing' : 'View'}
                </Button>
                <Button
                  variant="default"
                  size="compact-xs"
                  leftSection={<IconRestore size={10} />}
                  onClick={() => onRestore(version.id)}
                  loading={restoring}
                  disabled={restoreDisabled}
                >
                  Restore
                </Button>
              </Group>
            </Paper>
          );
        })}
      </div>
      {failure}
      {hasMore && (
        <Group justify="center">
          <Button variant="light" size="xs" onClick={onLoadMore} loading={loadingMore}>
            Load Older Versions
          </Button>
        </Group>
      )}

      <VersionDiff
        leftVersion={diffLeft ?? null}
        rightVersion={diffRight ?? null}
        attributes={attributes}
        derivativeTypes={derivativeTypes}
      />
    </Stack>
  );
}
