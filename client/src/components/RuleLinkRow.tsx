import { ActionIcon, Anchor, Badge, Box, Card, Group, Switch, Text, Tooltip } from '@mantine/core';
import { IconExternalLink, IconGripVertical, IconTrash } from '@tabler/icons-react';
import type { DragHandleProps } from '@/components/SortableList';

interface RuleLinkRowProps {
  name: string;
  enabled: boolean;
  description?: string | null;
  required: boolean;
  requiredTooltip: { on: string; off: string };
  isDragging: boolean;
  dragHandle: DragHandleProps;
  /** Hides the controls the server would refuse. */
  canEdit: boolean;
  onRequiredChange: (required: boolean) => void;
  onOpen: () => void;
  onUnlink: () => void;
}

/** One rule linked to words or to a derivative type. */
export default function RuleLinkRow({
  name,
  enabled,
  description,
  required,
  requiredTooltip,
  isDragging,
  dragHandle,
  canEdit,
  onRequiredChange,
  onOpen,
  onUnlink,
}: RuleLinkRowProps) {
  return (
    <Card
      withBorder
      radius="md"
      p="xs"
      style={{ backgroundColor: isDragging ? 'var(--mantine-color-body)' : undefined }}
    >
      <Group justify="space-between" wrap="nowrap" gap="sm">
        <Group gap="xs" wrap="nowrap" style={{ flex: 1, minWidth: 0 }}>
          {canEdit && (
            <ActionIcon
              variant="subtle"
              color="gray"
              size="sm"
              ref={dragHandle.ref}
              {...dragHandle.attributes}
              {...dragHandle.listeners}
              style={dragHandle.style}
              aria-label="Drag to reorder"
            >
              <IconGripVertical size={16} />
            </ActionIcon>
          )}
          <Anchor size="sm" fw={500} onClick={onOpen} style={{ minWidth: 0, flexShrink: 1 }}>
            <Text span truncate>
              {name}
            </Text>
          </Anchor>
          {!enabled && (
            <Tooltip label="Not evaluated until it is enabled in the editor">
              <Badge size="xs" variant="light" color="gray">
                Disabled
              </Badge>
            </Tooltip>
          )}
          {description && (
            <Text size="xs" c="dimmed" truncate style={{ minWidth: 0, flex: 1 }}>
              {description}
            </Text>
          )}
        </Group>
        <Group gap="xs" wrap="nowrap">
          <Tooltip label={required ? requiredTooltip.on : requiredTooltip.off}>
            <Box>
              <Switch
                label="Required"
                labelPosition="left"
                size="xs"
                checked={required}
                disabled={!canEdit}
                onChange={(e) => onRequiredChange(e.currentTarget.checked)}
              />
            </Box>
          </Tooltip>
          <Tooltip label="Open in editor">
            <ActionIcon variant="subtle" size="sm" color="blue" aria-label="Open in editor" onClick={onOpen}>
              <IconExternalLink size={14} />
            </ActionIcon>
          </Tooltip>
          {canEdit && (
            <Tooltip label="Unlink rule">
              <ActionIcon variant="subtle" size="sm" color="red" aria-label="Unlink rule" onClick={onUnlink}>
                <IconTrash size={14} />
              </ActionIcon>
            </Tooltip>
          )}
        </Group>
      </Group>
    </Card>
  );
}
