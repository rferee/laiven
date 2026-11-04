import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import {
  Anchor,
  Stack,
  Text,
  TextInput,
  NumberInput,
  Select,
  Paper,
  Divider,
  Button,
  Group,
  JsonInput,
  Badge,
  Switch,
  SegmentedControl,
  Fieldset,
  UnstyledButton,
} from '@mantine/core';
import { IconChevronDown, IconChevronUp } from '@tabler/icons-react';
import { useNodeTypes } from './useNodeTypes';
import { categoryColor } from './graphUtils';
import type { ConfigField, GraphEdge } from './types';
import type { Node } from '@xyflow/react';

interface NodeInspectorProps {
  node: Node | null;
  /** Undefined until loaded, so a saved value isn't reported as missing while waiting. */
  attributes?: Array<{ identifier: string; name: string }>;
  variables?: Array<{ name: string }>;
  /** Connected inputs take priority over the config field with the same key. */
  edges?: Array<Pick<GraphEdge, 'target' | 'targetHandle'>>;
  readOnly?: boolean;
  /** Text being typed into map fields, by mapDraftKey. Kept above this panel so it survives reselecting. */
  mapDrafts?: Record<string, string>;
  onMapDraftChange?: (key: string, text: string | null) => void;
  onUpdateNodeData: (nodeId: string, data: Record<string, unknown>) => void;
  onDeleteNode: (nodeId: string) => void;
}

type LiteralType = 'string' | 'integer' | 'boolean';

export function mapDraftKey(nodeId: string, fieldKey: string): string {
  return `${nodeId}:${fieldKey}`;
}

/** A map field's text as the engine needs it, or why it can't be used. */
export function parseMapText(text: string): { value: Record<string, string> | undefined; error: string | null } {
  if (text.trim() === '') return { value: undefined, error: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { value: undefined, error: `Not valid JSON yet: ${(err as Error).message}` };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { value: undefined, error: 'Must be an object, such as {"key": "value"}' };
  }
  const badKey = Object.entries(parsed).find(([, value]) => typeof value !== 'string')?.[0];
  if (badKey !== undefined) {
    return { value: undefined, error: `The value of "${badKey}" must be text` };
  }
  return { value: parsed as Record<string, string>, error: null };
}

/**
 * Follows what the engine does: Unicode mode is added unless asked for, and a pattern
 * valid only without it (a loose escape such as \-) still runs without it.
 */
function regexProblem(pattern: string, flags: string): string | null {
  if (pattern === '') return 'Enter a pattern: an empty one is an error when this node runs.';
  const unicodeFlags = /[uv]/.test(flags) ? flags : `${flags}u`;
  try {
    new RegExp(pattern, unicodeFlags);
    return null;
  } catch (err) {
    const message = (err as Error).message;
    if (unicodeFlags === flags || /\\[pP]\{|\\u\{/.test(pattern)) return message;
    try {
      new RegExp(pattern, flags);
      return null;
    } catch {
      return message;
    }
  }
}

const WHOLE_NUMBER_TEXT = /^[+-]?\d+$/;

/**
 * Whether the engine can read this as a literal whole number. Beyond the range a number
 * holds exactly, it keeps a value as its digits, so those stay text here too.
 */
function isWholeLiteral(value: unknown): boolean {
  if (typeof value === 'number') return Number.isSafeInteger(value);
  if (typeof value !== 'string' || value.trim() === '') return false;
  const number = Number(value);
  return Number.isSafeInteger(number) || (Number.isInteger(number) && WHOLE_NUMBER_TEXT.test(value.trim()));
}

function numberFieldValue(value: unknown): number | string {
  if (value === null || value === undefined || value === '') return '';
  const number = Number(value);
  if (!Number.isFinite(number)) return '';
  return typeof value === 'string' && !Number.isSafeInteger(number) && WHOLE_NUMBER_TEXT.test(value.trim())
    ? value.trim()
    : number;
}

/**
 * Keeps partial input such as "-" while typing. Clearing removes the value, so the
 * field goes back to meaning what an unset field means, rather than storing ''.
 */
function NumberField({
  label,
  description,
  placeholder,
  value,
  onCommit,
}: {
  label?: string;
  description?: string;
  placeholder?: string;
  value: unknown;
  onCommit: (value: number | undefined) => void;
}) {
  const stored = numberFieldValue(value);
  const [text, setText] = useState<number | string>(stored);

  useEffect(() => {
    setText((current) => (typeof current === 'string' && stored === '' ? current : stored));
  }, [stored]);

  return (
    <NumberInput
      label={label}
      description={description}
      placeholder={placeholder}
      size="xs"
      value={text}
      onChange={(next) => {
        setText(next);
        onCommit(typeof next === 'number' ? next : undefined);
      }}
    />
  );
}

/** What an integer field's text stores: a number while one holds it exactly, otherwise the digits. */
function integerFromText(text: string): number | string | undefined {
  const trimmed = text.trim();
  if (!isWholeLiteral(trimmed)) return undefined;
  const number = Number(trimmed);
  return Number.isSafeInteger(number) ? number : trimmed;
}

const INTEGER_INPUT = /^[+-]?\d*$/;

/**
 * The next value, counting exactly. Starts from every spelling the engine reads ("1e3",
 * "2.0"), and from zero with nothing typed yet. Text that isn't a whole number stays as it
 * is rather than turning into some unrelated number.
 */
function integerStep(text: string, step: bigint): string | null {
  const trimmed = text.trim();
  if (trimmed === '' || trimmed === '+' || trimmed === '-') return String(step);
  if (WHOLE_NUMBER_TEXT.test(trimmed)) return String(BigInt(trimmed) + step);
  const number = Number(trimmed);
  return Number.isSafeInteger(number) ? String(BigInt(number) + step) : null;
}

/**
 * A plain text box, because Mantine's NumberInput turns its value into a rounded number on
 * blur, on its steppers and while typing a negative one. Nothing here goes through a
 * number unless a number holds it exactly. Partial input such as "-" stays on screen, and
 * clearing removes the value.
 */
function IntegerField({
  error,
  value,
  onCommit,
}: {
  error?: string | null;
  value: unknown;
  onCommit: (value: number | string | undefined) => void;
}) {
  const [text, setText] = useState(value === null || value === undefined ? '' : String(value));

  useEffect(() => {
    // The text on screen may be another spelling of this value, such as "-0" or "+5".
    setText((current) => (integerFromText(current) === value ? current : value === null || value === undefined ? '' : String(value)));
  }, [value]);

  const apply = (next: string) => {
    setText(next);
    onCommit(integerFromText(next));
  };

  const stepBy = (step: bigint) => {
    const next = integerStep(text, step);
    if (next !== null) apply(next);
  };

  const stepper = (direction: 'up' | 'down') => (
    <UnstyledButton
      className={NumberInput.classes.control}
      data-direction={direction}
      tabIndex={-1}
      aria-hidden
      // Not a click on the way out of the text box: the focus stays where it is.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => stepBy(direction === 'up' ? 1n : -1n)}
    >
      {direction === 'up' ? <IconChevronUp size={10} /> : <IconChevronDown size={10} />}
    </UnstyledButton>
  );

  return (
    <TextInput
      size="xs"
      inputMode="numeric"
      error={error}
      value={text}
      rightSectionWidth={17}
      rightSection={
        <div className={NumberInput.classes.controls} style={{ '--ni-chevron-size': 'var(--ni-chevron-size-xs)' } as CSSProperties}>
          {stepper('up')}
          {stepper('down')}
        </div>
      }
      onChange={(event) => {
        const next = event.currentTarget.value;
        // Only digits and a sign get in. A stored value that is something else can be deleted.
        if (INTEGER_INPUT.test(next.trim()) || (!INTEGER_INPUT.test(text.trim()) && next.length < text.length)) apply(next);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        stepBy(event.key === 'ArrowUp' ? 1n : -1n);
      }}
    />
  );
}

function missingOption(value: unknown, known: string[] | undefined): string | null {
  if (known === undefined || value === undefined || value === null || value === '') return null;
  return known.includes(String(value)) ? null : `"${String(value)}" is saved here but no longer exists`;
}

export function NodeInspector({
  node,
  attributes,
  variables,
  edges = [],
  readOnly = false,
  mapDrafts = {},
  onMapDraftChange,
  onUpdateNodeData,
  onDeleteNode,
}: NodeInspectorProps) {
  const { getNodeTypeInfo } = useNodeTypes();

  if (!node) {
    return (
      <Stack p="sm" align="center" justify="center" h="100%">
        <Text size="sm" c="dimmed">
          Select a node to inspect
        </Text>
      </Stack>
    );
  }

  const nodeInfo = getNodeTypeInfo(node.type!);

  if (!nodeInfo) {
    return (
      <Stack p="sm" gap="sm">
        <Text size="sm" c="red">
          Unknown node type: {node.type}
        </Text>
        <Text size="xs" c="dimmed">
          The server has no such node, so this graph can't be saved while it is here.
        </Text>
        {!readOnly && (
          <Button color="red" variant="light" size="xs" onClick={() => onDeleteNode(node.id)}>
            Delete Node
          </Button>
        )}
      </Stack>
    );
  }

  const updateField = (key: string, value: unknown) => {
    onUpdateNodeData(node.id, { ...node.data, [key]: value });
  };

  const updateFields = (updates: Record<string, unknown>) => {
    onUpdateNodeData(node.id, { ...node.data, ...updates });
  };

  /** Back to never set, which isn't always the same as empty. */
  const removeField = (key: string) => {
    const { [key]: _removed, ...rest } = node.data;
    onUpdateNodeData(node.id, rest);
  };

  const connectedPorts = new Set(
    edges.filter((edge) => edge.target === node.id).map((edge) => edge.targetHandle),
  );

  const fieldDescription = (field: ConfigField): string | undefined => {
    if (!connectedPorts.has(field.key)) return field.description;
    const note = 'Not used while its input is connected.';
    return field.description ? `${field.description} ${note}` : note;
  };

  const renderField = (field: ConfigField) => {
    const currentValue = node.data[field.key];
    const description = fieldDescription(field);

    switch (field.type) {
      case 'text':
      case 'regex': {
        const isUnset = currentValue === undefined || currentValue === null;
        const error =
          field.type === 'regex' && !connectedPorts.has(field.key)
            ? regexProblem(String(currentValue ?? ''), String(node.data.flags ?? ''))
            : null;
        return (
          <Stack key={field.key} gap={2}>
            <TextInput
              label={field.label}
              description={description}
              error={error}
              size="xs"
              value={String(currentValue ?? '')}
              onChange={(e) => updateField(field.key, e.target.value)}
              placeholder={
                field.unsetLabel ?? (field.type === 'regex' ? 'Regular expression...' : undefined)
              }
            />
            {field.unsetLabel !== undefined && (
              <Group gap={6} wrap="nowrap" justify="space-between">
                <Text size="xs" c="dimmed">
                  {isUnset
                    ? `Not set: uses ${field.unsetLabel}`
                    : currentValue === ''
                      ? 'Set to empty, which is not the same as not set'
                      : 'Set'}
                </Text>
                {!readOnly && !isUnset && (
                  <Anchor component="button" type="button" size="xs" onClick={() => removeField(field.key)}>
                    Use default
                  </Anchor>
                )}
                {!readOnly && isUnset && (
                  <Anchor component="button" type="button" size="xs" onClick={() => updateField(field.key, '')}>
                    Set empty
                  </Anchor>
                )}
              </Group>
            )}
          </Stack>
        );
      }

      case 'number':
        return (
          <NumberField
            key={field.key}
            label={field.label}
            description={description}
            placeholder={field.unsetLabel ?? 'Not set'}
            value={currentValue}
            onCommit={(next) => (next === undefined ? removeField(field.key) : updateField(field.key, next))}
          />
        );

      case 'boolean':
        return (
          <Switch
            key={field.key}
            label={field.label}
            description={description}
            size="xs"
            checked={currentValue === true || currentValue === 'true'}
            onChange={(e) => updateField(field.key, e.currentTarget.checked)}
          />
        );

      case 'select':
        return (
          <Select
            key={field.key}
            label={field.label}
            description={description}
            size="xs"
            allowDeselect={false}
            placeholder={field.unsetLabel ? `Not set: uses ${field.unsetLabel.replace(/_/g, ' ')}` : 'Choose...'}
            error={missingOption(currentValue, field.options)}
            data={
              field.options?.map((o) => ({
                value: o,
                label: o.replace(/_/g, ' '),
              })) ?? []
            }
            value={currentValue === undefined || currentValue === null ? null : String(currentValue)}
            onChange={(val) => updateField(field.key, val)}
          />
        );

      case 'attribute':
        return (
          <Select
            key={field.key}
            label={field.label}
            description={description}
            size="xs"
            allowDeselect={false}
            placeholder="Choose an attribute..."
            error={missingOption(currentValue, attributes?.map((a) => a.identifier))}
            data={
              attributes?.map((a) => ({
                value: a.identifier,
                label: a.name,
              })) ?? []
            }
            value={currentValue === undefined || currentValue === null ? null : String(currentValue)}
            onChange={(val) => updateField(field.key, val)}
            searchable
          />
        );

      case 'variable':
        return (
          <Select
            key={field.key}
            label={field.label}
            description={description}
            size="xs"
            allowDeselect={false}
            placeholder="Choose a variable..."
            error={missingOption(currentValue, variables?.map((v) => v.name))}
            data={variables?.map((s) => ({ value: s.name, label: s.name })) ?? []}
            value={currentValue === undefined || currentValue === null ? null : String(currentValue)}
            onChange={(val) => updateField(field.key, val)}
            searchable
          />
        );

      case 'map': {
        const draftKey = mapDraftKey(node.id, field.key);
        const text =
          mapDrafts[draftKey] ??
          (currentValue === undefined || currentValue === null
            ? ''
            : JSON.stringify(currentValue, null, 2));
        return (
          <JsonInput
            key={draftKey}
            label={field.label}
            description={description}
            size="xs"
            value={text}
            error={parseMapText(text).error}
            onChange={(val) => {
              onMapDraftChange?.(draftKey, val);
              const { value, error } = parseMapText(val);
              if (error) return;
              if (value === undefined) removeField(field.key);
              else updateField(field.key, value);
            }}
            onBlur={() => {
              // Valid text goes back to being shown from the node data, formatted.
              if (!parseMapText(text).error) onMapDraftChange?.(draftKey, null);
            }}
            minRows={3}
            autosize
            placeholder='{"key": "value"}'
          />
        );
      }

      case 'literal': {
        const rawType = node.data.valueType;
        const hasType = rawType === 'string' || rawType === 'integer' || rawType === 'boolean';
        const valueType = hasType ? (rawType as LiteralType) : null;

        const handleTypeChange = (next: string) => {
          const nextType = next as LiteralType;
          if (nextType === 'string') {
            updateFields({
              valueType: nextType,
              [field.key]: currentValue == null ? '' : String(currentValue),
            });
          } else if (nextType === 'integer') {
            // The engine reports a value that isn't a whole number, so a bad one is
            // dropped here and the field shows that it needs filling in.
            const { [field.key]: _dropped, ...rest } = node.data;
            onUpdateNodeData(node.id, {
              ...rest,
              valueType: nextType,
              ...(isWholeLiteral(currentValue) ? { [field.key]: numberFieldValue(currentValue) } : {}),
            });
          } else {
            updateFields({
              valueType: nextType,
              [field.key]: currentValue === true || currentValue === 'true',
            });
          }
        };

        const integerError =
          valueType === 'integer' && !isWholeLiteral(currentValue)
            ? 'Enter a whole number: without one this node reports an error.'
            : null;

        return (
          <Stack key={field.key} gap={4}>
            <Text size="xs" fw={500}>
              {field.label}
            </Text>
            {description && (
              <Text size="xs" c="dimmed">
                {description}
              </Text>
            )}
            <SegmentedControl
              size="xs"
              value={valueType ?? ''}
              onChange={handleTypeChange}
              data={(field.options ?? ['string', 'integer', 'boolean']).map((option) => ({
                value: option,
                label: option.charAt(0).toUpperCase() + option.slice(1),
              }))}
            />
            {!valueType && (
              <Text size="xs" c="dimmed">
                No type chosen: outputs the saved value as it is
                {currentValue === undefined || currentValue === null ? ', which is nothing.' : '.'}
              </Text>
            )}
            {(valueType === 'string' || !valueType) && (
              <TextInput
                size="xs"
                value={String(currentValue ?? '')}
                onChange={(e) => updateField(field.key, e.target.value)}
              />
            )}
            {valueType === 'integer' && (
              <IntegerField
                error={integerError}
                value={currentValue}
                onCommit={(next) =>
                  next === undefined ? removeField(field.key) : updateField(field.key, next)
                }
              />
            )}
            {valueType === 'boolean' && (
              <Switch
                size="xs"
                checked={currentValue === true || currentValue === 'true'}
                onChange={(e) => updateField(field.key, e.currentTarget.checked)}
                label={currentValue === true || currentValue === 'true' ? 'true' : 'false'}
              />
            )}
          </Stack>
        );
      }

      default:
        return null;
    }
  };

  return (
    <Stack gap="sm" p="sm" style={{ height: '100%', overflow: 'auto' }}>
      <Text fw={600} size="sm">
        Node Inspector
      </Text>

      <Paper p="xs" withBorder>
        <Group justify="space-between">
          <Text size="sm" fw={500}>
            {nodeInfo.label}
          </Text>
          <Badge size="xs" color={categoryColor(nodeInfo.category)}>
            {nodeInfo.category}
          </Badge>
        </Group>
        <Text size="xs" c="dimmed">
          ID: {node.id}
        </Text>
      </Paper>

      {nodeInfo.description && (
        <Paper p="xs" withBorder bg="var(--mantine-color-default-hover)">
          <Text size="xs" c="dimmed">
            {nodeInfo.description}
          </Text>
        </Paper>
      )}

      {nodeInfo.configFields && nodeInfo.configFields.length > 0 && (
        <>
          <Divider label="Configuration" labelPosition="center" />
          <Fieldset disabled={readOnly} variant="unstyled" p={0}>
            <Stack gap="sm">{nodeInfo.configFields.map(renderField)}</Stack>
          </Fieldset>
        </>
      )}

      <Divider label="Ports" labelPosition="center" />
      {nodeInfo.inputs.length > 0 && (
        <Stack gap={2}>
          <Text size="xs" fw={500}>
            Inputs
          </Text>
          {nodeInfo.inputs.map((port) => (
            <Text key={port.id} size="xs" c="dimmed">
              {port.label} ({port.type})
            </Text>
          ))}
        </Stack>
      )}
      {nodeInfo.outputs.length > 0 && (
        <Stack gap={2}>
          <Text size="xs" fw={500}>
            Outputs
          </Text>
          {nodeInfo.outputs.map((port) => (
            <Text key={port.id} size="xs" c="dimmed">
              {port.label} ({port.type})
            </Text>
          ))}
        </Stack>
      )}

      {!readOnly && (
        <>
          <Divider />
          <Button color="red" variant="light" size="xs" onClick={() => onDeleteNode(node.id)}>
            Delete Node
          </Button>
        </>
      )}
    </Stack>
  );
}
