import { useCallback } from 'react';
import {
  Paper,
  Group,
  Stack,
  Select,
  MultiSelect,
  TextInput,
  NumberInput,
  ActionIcon,
  SegmentedControl,
  Button,
  Text,
  Switch,
  Tooltip,
  Box,
} from '@mantine/core';
import {
  IconPlus,
  IconTrash,
  IconFolderPlus,
} from '@tabler/icons-react';
import type { Attribute } from '@/api/attributes';
import type { SearchConditionNode as ApiConditionNode } from '@/api/words';

export type LogicOperator = 'AND' | 'OR' | 'NOT';

export interface SearchConditionNode {
  id: string;
  type: 'condition';
  attributeId: string;
  operator: string;
  value: unknown;
  valueTo?: unknown; // for "between" operator
}

export interface SearchGroupNode {
  id: string;
  type: 'group';
  logic: LogicOperator;
  children: SearchNode[];
}

export type SearchNode = SearchConditionNode | SearchGroupNode;

const STRING_OPERATORS = [
  { value: 'equals', label: 'equals' },
  { value: 'not_equals', label: 'not equals' },
  { value: 'contains', label: 'contains' },
  { value: 'not_contains', label: 'not contains' },
  { value: 'starts_with', label: 'starts with' },
  { value: 'ends_with', label: 'ends with' },
  { value: 'is_empty', label: 'is empty' },
  { value: 'is_not_empty', label: 'is not empty' },
];

const ONE_OF_OPERATORS = [
  { value: 'equals', label: 'equals' },
  { value: 'not_equals', label: 'not equals' },
  { value: 'is_one_of', label: 'is one of' },
  { value: 'is_not_one_of', label: 'is not one of' },
];

const INTEGER_OPERATORS = [
  { value: 'equals', label: 'equals' },
  { value: 'not_equals', label: 'not equals' },
  { value: 'greater_than', label: 'greater than' },
  { value: 'less_than', label: 'less than' },
  { value: 'between', label: 'between' },
];

const BOOLEAN_OPERATORS = [
  { value: 'equals', label: 'equals' },
];

const RELATION_OPERATORS = [
  { value: 'equals', label: 'equals' },
  { value: 'is_empty', label: 'is empty' },
  { value: 'is_not_empty', label: 'is not empty' },
];

const MULTI_RELATION_OPERATORS = [
  { value: 'contains', label: 'contains' },
  { value: 'is_empty', label: 'is empty' },
  { value: 'is_not_empty', label: 'is not empty' },
  { value: 'count_equals', label: 'count equals' },
  { value: 'count_greater_than', label: 'count greater than' },
  { value: 'count_less_than', label: 'count less than' },
];

function getOperatorsForType(type: Attribute['type']) {
  switch (type) {
    case 'string':
      return STRING_OPERATORS;
    case 'one-of':
      return ONE_OF_OPERATORS;
    case 'integer':
      return INTEGER_OPERATORS;
    case 'boolean':
      return BOOLEAN_OPERATORS;
    case 'single-relation':
      return RELATION_OPERATORS;
    case 'multiple-relation':
      return MULTI_RELATION_OPERATORS;
    default:
      return STRING_OPERATORS;
  }
}

const NO_VALUE_OPERATORS = new Set(['is_empty', 'is_not_empty']);
const LIST_OPERATORS = new Set(['is_one_of', 'is_not_one_of']);
const NUMBER_OPERATORS = new Set(['greater_than', 'less_than', 'count_equals', 'count_greater_than', 'count_less_than']);

/** The starting value of a condition: a boolean shows False, so that's what it holds. */
function initialValue(attributeType: Attribute['type'] | undefined, operator: string): unknown {
  if (attributeType === 'boolean') return false;
  return LIST_OPERATORS.has(operator) ? [] : '';
}

let _nextId = 1;
function generateId(): string {
  return `node_${Date.now()}_${_nextId++}`;
}

export function createEmptyCondition(): SearchConditionNode {
  return {
    id: generateId(),
    type: 'condition',
    attributeId: '',
    operator: '',
    value: '',
  };
}

export function createEmptyGroup(): SearchGroupNode {
  return {
    id: generateId(),
    type: 'group',
    logic: 'AND',
    children: [createEmptyCondition()],
  };
}

interface AdvancedSearchBuilderProps {
  attributes: Attribute[];
  rootGroup: SearchGroupNode;
  onQueryChange: (group: SearchGroupNode) => void;
}

function updateNodeInTree(
  root: SearchGroupNode,
  nodeId: string,
  updater: (node: SearchNode) => SearchNode,
): SearchGroupNode {
  if (root.id === nodeId) {
    return updater(root) as SearchGroupNode;
  }
  return {
    ...root,
    children: root.children.map((child) => {
      if (child.id === nodeId) {
        return updater(child);
      }
      if (child.type === 'group') {
        return updateNodeInTree(child, nodeId, updater);
      }
      return child;
    }),
  };
}

function removeNodeFromTree(
  root: SearchGroupNode,
  nodeId: string,
): SearchGroupNode {
  return {
    ...root,
    children: root.children
      .filter((child) => child.id !== nodeId)
      .map((child) => {
        if (child.type === 'group') {
          return removeNodeFromTree(child, nodeId);
        }
        return child;
      }),
  };
}

function addChildToGroup(
  root: SearchGroupNode,
  groupId: string,
  newChild: SearchNode,
): SearchGroupNode {
  if (root.id === groupId) {
    return {
      ...root,
      children: [...root.children, newChild],
    };
  }
  return {
    ...root,
    children: root.children.map((child) => {
      if (child.type === 'group') {
        return addChildToGroup(child, groupId, newChild);
      }
      return child;
    }),
  };
}

interface ConditionRowProps {
  condition: SearchConditionNode;
  attributes: Attribute[];
  onUpdate: (id: string, updates: Partial<SearchConditionNode>) => void;
  onRemove: (id: string) => void;
}

/** What a NumberInput shows: a partly typed number such as "-" has to stay in the box. */
function numberInputValue(value: unknown): number | string {
  return typeof value === 'number' || typeof value === 'string' ? value : '';
}

function ConditionRow({ condition, attributes, onUpdate, onRemove }: ConditionRowProps) {
  const selectedAttribute = attributes.find((a) => a.id === condition.attributeId);
  const operators = selectedAttribute
    ? getOperatorsForType(selectedAttribute.type)
    : [];
  const needsValue = !NO_VALUE_OPERATORS.has(condition.operator);
  const isBetween = condition.operator === 'between';

  const attributeOptions = attributes.map((a) => ({
    value: a.id,
    label: a.name,
  }));

  const handleAttributeChange = (val: string | null) => {
    const attr = attributes.find((a) => a.id === val);
    const newOps = attr ? getOperatorsForType(attr.type) : [];
    const operator = newOps.length > 0 ? newOps[0].value : '';
    onUpdate(condition.id, {
      attributeId: val ?? '',
      operator,
      value: initialValue(attr?.type, operator),
      valueTo: undefined,
    });
  };

  const handleOperatorChange = (val: string | null) => {
    const operator = val ?? '';
    // A list and a single value don't convert into each other, and a text
    // value from one operator can't stand in for a number in another.
    const keepsValue =
      LIST_OPERATORS.has(operator) === LIST_OPERATORS.has(condition.operator) &&
      NUMBER_OPERATORS.has(operator) === NUMBER_OPERATORS.has(condition.operator) &&
      operator !== 'between' &&
      condition.operator !== 'between';
    onUpdate(
      condition.id,
      keepsValue
        ? { operator }
        : {
            operator,
            value: initialValue(selectedAttribute?.type, operator),
            valueTo: undefined,
          },
    );
  };

  const renderValueInput = () => {
    if (!needsValue || !selectedAttribute) return null;

    const attrType = selectedAttribute.type;

    if (attrType === 'boolean') {
      return (
        <Switch
          checked={condition.value === true}
          onChange={(e) => onUpdate(condition.id, { value: e.currentTarget.checked })}
          label={condition.value === true ? 'True' : 'False'}
          size="sm"
          style={{ minWidth: 100 }}
        />
      );
    }

    if (attrType === 'integer') {
      if (isBetween) {
        return (
          <Group gap="xs" wrap="nowrap">
            <NumberInput
              placeholder="From"
              value={numberInputValue(condition.value)}
              onChange={(val) => onUpdate(condition.id, { value: val })}
              size="sm"
              style={{ width: 100 }}
            />
            <Text size="sm" c="dimmed">to</Text>
            <NumberInput
              placeholder="To"
              value={numberInputValue(condition.valueTo)}
              onChange={(val) => onUpdate(condition.id, { valueTo: val })}
              size="sm"
              style={{ width: 100 }}
            />
          </Group>
        );
      }
      return (
        <NumberInput
          placeholder="Value"
          value={numberInputValue(condition.value)}
          onChange={(val) => onUpdate(condition.id, { value: val })}
          size="sm"
          style={{ minWidth: 120 }}
        />
      );
    }

    if (attrType === 'one-of') {
      const opts = (selectedAttribute.options ?? []).map((o) => ({
        value: o,
        label: o,
      }));

      if (condition.operator === 'is_one_of' || condition.operator === 'is_not_one_of') {
        return (
          <MultiSelect
            placeholder={Array.isArray(condition.value) && condition.value.length > 0 ? undefined : 'Select values'}
            data={opts}
            value={Array.isArray(condition.value) ? (condition.value as string[]) : []}
            onChange={(val) => onUpdate(condition.id, { value: val })}
            size="sm"
            style={{ minWidth: 160 }}
            searchable
            clearable
          />
        );
      }

      return (
        <Select
          placeholder="Select value"
          data={opts}
          value={condition.value ? String(condition.value) : null}
          onChange={(val) => onUpdate(condition.id, { value: val ?? '' })}
          size="sm"
          style={{ minWidth: 160 }}
          searchable
          clearable
        />
      );
    }

    if (NUMBER_OPERATORS.has(condition.operator)) {
      return (
        <NumberInput
          placeholder="Count"
          value={numberInputValue(condition.value)}
          onChange={(val) => onUpdate(condition.id, { value: val })}
          size="sm"
          min={0}
          allowDecimal={false}
          style={{ minWidth: 120 }}
        />
      );
    }

    // Default: string-like text input (also for relations, etc.)
    return (
      <TextInput
        placeholder="Value"
        value={condition.value != null ? String(condition.value) : ''}
        onChange={(e) => onUpdate(condition.id, { value: e.currentTarget.value })}
        size="sm"
        style={{ minWidth: 160 }}
      />
    );
  };

  return (
    <Group gap="xs" wrap="nowrap" align="flex-end">
      <Select
        placeholder="Attribute"
        data={attributeOptions}
        value={condition.attributeId || null}
        onChange={handleAttributeChange}
        size="sm"
        style={{ minWidth: 160 }}
        searchable
      />
      <Select
        placeholder="Operator"
        data={operators}
        value={condition.operator || null}
        onChange={handleOperatorChange}
        size="sm"
        style={{ minWidth: 140 }}
        disabled={!selectedAttribute}
      />
      {renderValueInput()}
      <Tooltip label="Remove condition">
        <ActionIcon
          variant="subtle"
          color="red"
          size="sm"
          onClick={() => onRemove(condition.id)}
        >
          <IconTrash size={14} />
        </ActionIcon>
      </Tooltip>
    </Group>
  );
}

interface ConditionGroupProps {
  group: SearchGroupNode;
  attributes: Attribute[];
  rootGroup: SearchGroupNode;
  onRootChange: (newRoot: SearchGroupNode) => void;
  depth: number;
  isRoot?: boolean;
}

function ConditionGroup({
  group,
  attributes,
  rootGroup,
  onRootChange,
  depth,
  isRoot = false,
}: ConditionGroupProps) {
  const handleLogicChange = useCallback(
    (val: string) => {
      const updated = updateNodeInTree(rootGroup, group.id, (node) => ({
        ...node,
        logic: val as LogicOperator,
      })) as SearchGroupNode;
      onRootChange(updated);
    },
    [rootGroup, group.id, onRootChange],
  );

  const handleAddCondition = useCallback(() => {
    const updated = addChildToGroup(rootGroup, group.id, createEmptyCondition());
    onRootChange(updated);
  }, [rootGroup, group.id, onRootChange]);

  const handleAddGroup = useCallback(() => {
    const updated = addChildToGroup(rootGroup, group.id, createEmptyGroup());
    onRootChange(updated);
  }, [rootGroup, group.id, onRootChange]);

  const handleRemoveNode = useCallback(
    (nodeId: string) => {
      const updated = removeNodeFromTree(rootGroup, nodeId);
      onRootChange(updated);
    },
    [rootGroup, onRootChange],
  );

  const handleUpdateCondition = useCallback(
    (nodeId: string, updates: Partial<SearchConditionNode>) => {
      const updated = updateNodeInTree(rootGroup, nodeId, (node) => ({
        ...node,
        ...updates,
      } as SearchNode)) as SearchGroupNode;
      onRootChange(updated);
    },
    [rootGroup, onRootChange],
  );

  const handleRemoveGroup = useCallback(() => {
    if (isRoot) return;
    const updated = removeNodeFromTree(rootGroup, group.id);
    onRootChange(updated);
  }, [rootGroup, group.id, isRoot, onRootChange]);

  const borderColor = depth === 0 ? 'var(--mantine-color-dark-4)' : 'var(--mantine-color-dark-5)';

  return (
    <Paper
      p="sm"
      radius="sm"
      withBorder
      style={{
        borderColor,
        borderStyle: depth > 0 ? 'dashed' : 'solid',
        backgroundColor: depth > 0 ? 'var(--mantine-color-dark-7)' : undefined,
      }}
    >
      <Stack gap="xs">
        <Group gap="xs" justify="space-between">
          <Group gap="xs">
            <SegmentedControl
              size="xs"
              data={[
                { label: 'AND', value: 'AND' },
                { label: 'OR', value: 'OR' },
                { label: 'NOT', value: 'NOT' },
              ]}
              value={group.logic}
              onChange={handleLogicChange}
            />
            {group.logic === 'NOT' && (
              <Text size="xs" c="dimmed" fs="italic">
                Negates all conditions in this group
              </Text>
            )}
          </Group>
          {!isRoot && (
            <Tooltip label="Remove group">
              <ActionIcon
                variant="subtle"
                color="red"
                size="sm"
                onClick={handleRemoveGroup}
              >
                <IconTrash size={14} />
              </ActionIcon>
            </Tooltip>
          )}
        </Group>

        {group.children.map((child) =>
          child.type === 'condition' ? (
            <Box key={child.id} ml="md">
              <ConditionRow
                condition={child}
                attributes={attributes}
                onUpdate={handleUpdateCondition}
                onRemove={handleRemoveNode}
              />
            </Box>
          ) : (
            <Box key={child.id} ml="md">
              <ConditionGroup
                group={child}
                attributes={attributes}
                rootGroup={rootGroup}
                onRootChange={onRootChange}
                depth={depth + 1}
              />
            </Box>
          ),
        )}

        {group.children.length === 0 && (
          <Text size="sm" c="dimmed" fs="italic" ta="center" py="xs">
            No conditions. Add one below.
          </Text>
        )}

        <Group gap="xs" ml="md">
          <Button
            variant="subtle"
            size="xs"
            leftSection={<IconPlus size={14} />}
            onClick={handleAddCondition}
          >
            Add Condition
          </Button>
          <Button
            variant="subtle"
            size="xs"
            leftSection={<IconFolderPlus size={14} />}
            onClick={handleAddGroup}
            color="sunset"
          >
            Add Group
          </Button>
        </Group>
      </Stack>
    </Paper>
  );
}

export default function AdvancedSearchBuilder({
  attributes,
  rootGroup,
  onQueryChange,
}: AdvancedSearchBuilderProps) {
  return (
    <ConditionGroup
      group={rootGroup}
      attributes={attributes}
      rootGroup={rootGroup}
      onRootChange={onQueryChange}
      depth={0}
      isRoot
    />
  );
}

// --- Utility: Convert SearchGroupNode tree to the API's condition tree ---

function isFilledIn(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

function isNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value);
}

/** The condition as a filter, or null while it's still being filled in. */
function buildCondition(
  condition: SearchConditionNode,
  attributes: Attribute[],
): ApiConditionNode | null {
  const { attributeId, operator, value, valueTo } = condition;
  if (!attributeId || !operator) return null;
  const attr = attributes.find((a) => a.id === attributeId);
  if (!attr) return null;

  const base = { type: 'attribute' as const, field: attr.identifier, operator };

  if (NO_VALUE_OPERATORS.has(operator)) return base;
  if (operator === 'between') {
    return isNumber(value) && isNumber(valueTo) ? { ...base, value: [value, valueTo] } : null;
  }
  if (LIST_OPERATORS.has(operator)) {
    return Array.isArray(value) && value.length > 0 ? { ...base, value } : null;
  }
  if (attr.type === 'integer' || NUMBER_OPERATORS.has(operator)) {
    return isNumber(value) ? { ...base, value } : null;
  }
  if (attr.type === 'boolean') {
    // The word editor shows a boolean that was never set as No, so False finds those too.
    return value === true
      ? { ...base, value: true }
      : { logic: 'OR', children: [{ ...base, value: false }, { ...base, operator: 'is_empty' }] };
  }
  return isFilledIn(value) ? { ...base, value } : null;
}

/**
 * The tree the search endpoint takes, leaving out conditions still being filled
 * in and groups left with none. Null when there is nothing to filter on.
 */
export function buildSearchConditions(
  group: SearchGroupNode,
  attributes: Attribute[],
): ApiConditionNode | null {
  const children = group.children
    .map((child) =>
      child.type === 'condition'
        ? buildCondition(child, attributes)
        : buildSearchConditions(child, attributes),
    )
    .filter((child): child is ApiConditionNode => child !== null);

  return children.length > 0 ? { logic: group.logic, children } : null;
}

// --- Utility: keep a tree in the URL ---

const MAX_SERIALIZED_DEPTH = 16;

interface SerializedNode {
  logic?: LogicOperator;
  children?: SerializedNode[];
  attributeId?: string;
  operator?: string;
  value?: unknown;
  valueTo?: unknown;
}

function toSerialized(node: SearchNode): SerializedNode {
  if (node.type === 'group') {
    return { logic: node.logic, children: node.children.map(toSerialized) };
  }
  const { attributeId, operator, value, valueTo } = node;
  return { attributeId, operator, value, valueTo };
}

/** The tree as text for a search param, or null if no condition has an attribute yet. */
export function serializeSearchTree(group: SearchGroupNode): string | null {
  const hasCondition = (node: SearchNode): boolean =>
    node.type === 'group' ? node.children.some(hasCondition) : !!node.attributeId;
  return hasCondition(group) ? JSON.stringify(toSerialized(group)) : null;
}

function fromSerialized(raw: unknown, depth: number): SearchNode | null {
  if (typeof raw !== 'object' || raw === null || depth > MAX_SERIALIZED_DEPTH) return null;
  const node = raw as SerializedNode;
  if (node.logic !== undefined || node.children !== undefined) {
    if (!['AND', 'OR', 'NOT'].includes(node.logic ?? '') || !Array.isArray(node.children)) return null;
    const children = node.children.map((child) => fromSerialized(child, depth + 1));
    if (children.some((child) => child === null)) return null;
    return { id: generateId(), type: 'group', logic: node.logic!, children: children as SearchNode[] };
  }
  return {
    id: generateId(),
    type: 'condition',
    attributeId: typeof node.attributeId === 'string' ? node.attributeId : '',
    operator: typeof node.operator === 'string' ? node.operator : '',
    value: node.value ?? '',
    valueTo: node.valueTo,
  };
}

/** Reads what serializeSearchTree wrote. A link that was cut or edited gives null. */
export function parseSearchTree(text: string | null): SearchGroupNode | null {
  if (!text) return null;
  try {
    const node = fromSerialized(JSON.parse(text), 1);
    return node?.type === 'group' ? node : null;
  } catch {
    return null;
  }
}
