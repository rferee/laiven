import { memo, useCallback, useMemo } from 'react';
import { Handle, Position, useStore, type NodeProps, type ReactFlowState } from '@xyflow/react';
import { Paper, Text, Stack, Badge, Group, Tooltip } from '@mantine/core';
import { useNodeTypes } from './useNodeTypes';
import {
  categoryColor as colorOfCategory,
  formatTraceValue,
  SKIP_REASONS,
  TRACE_COLORS,
  traceOutputEntries,
} from './graphUtils';
import type { TraceStep } from './types';

const portTypeColors: Record<string, string> = {
  string: '#8880F0',   // atlantis
  boolean: '#E89768',  // sunset
  number: '#97d47d',   // elven
  any: '#D3D3D3',      // body text
  array: '#8880F0',    // atlantis
};

const UNDECLARED_PORT_NOTE = 'A saved connection to a port this node no longer lists.';
const UNDECLARED_PORT_STYLE = {
  width: 10,
  height: 10,
  background: '#868e96',
  border: '2px solid white',
  top: 'auto',
};

interface CustomNodeData {
  [key: string]: unknown;
  _traceStep?: TraceStep;
}

/** The handles this node's edges use, as `target:<id>` and `source:<id>`. */
function useEdgeHandles(id: string): string[] {
  const handles = useStore(
    useCallback(
      (state: ReactFlowState) =>
        JSON.stringify([
          ...new Set(
            state.edges.flatMap((edge) => [
              ...(edge.target === id ? [`target:${edge.targetHandle ?? ''}`] : []),
              ...(edge.source === id ? [`source:${edge.sourceHandle ?? ''}`] : []),
            ]),
          ),
        ]),
      [id],
    ),
  );
  return useMemo(() => JSON.parse(handles) as string[], [handles]);
}

/**
 * A saved node whose type the server no longer has. Its edges get handles here so they
 * are drawn and can be deleted, rather than being invisible but still saved.
 */
function UnknownNode({
  type,
  selected,
  handles,
}: {
  type: string;
  selected?: boolean;
  handles: string[];
}) {
  return (
    <Paper
      p="xs"
      shadow="sm"
      style={{ border: `2px solid ${selected ? '#E89768' : TRACE_COLORS.error.border}`, borderRadius: 0 }}
    >
      <Text size="xs" c="red" fw={600}>
        Unknown node: {type}
      </Text>
      <Text size="xs" c="dimmed">
        The server has no such node. Delete it to save this graph.
      </Text>
      {handles.map((handle) => {
        const [side, ...rest] = handle.split(':');
        const isTarget = side === 'target';
        return (
          <Handle
            key={handle}
            type={isTarget ? 'target' : 'source'}
            position={isTarget ? Position.Left : Position.Right}
            id={rest.join(':') || undefined}
          />
        );
      })}
    </Paper>
  );
}

function CustomNode({ id, data, type, selected }: NodeProps & { type: string }) {
  const { getNodeTypeInfo } = useNodeTypes();
  const nodeInfo = getNodeTypeInfo(type);
  const traceStep = (data as CustomNodeData)?._traceStep as TraceStep | undefined;
  const edgeHandles = useEdgeHandles(id);

  if (!nodeInfo) {
    return <UnknownNode type={type} selected={selected} handles={edgeHandles} />;
  }

  // Stored graphs can use ports the node no longer lists, such as older input names. Those
  // edges still run, so they get a port too, to be drawn and to be deleted. An edge with no
  // handle attaches to the node's first port and needs none.
  const undeclaredPorts = (side: 'target' | 'source', declared: Array<{ id: string }>) =>
    edgeHandles
      .filter((handle) => handle.startsWith(`${side}:`))
      .map((handle) => handle.slice(side.length + 1))
      .filter((port) => port && !declared.some((known) => known.id === port));
  const undeclaredInputs = undeclaredPorts('target', nodeInfo.inputs);
  const undeclaredOutputs = undeclaredPorts('source', nodeInfo.outputs);

  const categoryColor = colorOfCategory(nodeInfo.category);

  let borderColor = selected ? '#E89768' : 'var(--mantine-color-default-border)';
  let bgColor = 'var(--mantine-color-body)';

  if (traceStep) {
    borderColor = TRACE_COLORS[traceStep.status].border;
    bgColor = TRACE_COLORS[traceStep.status].background;
  }

  const traceInputEntries =
    traceStep && traceStep.status === 'success' && traceStep.inputs
      ? Object.entries(traceStep.inputs)
      : [];

  return (
    <Paper
      shadow="sm"
      p={0}
      style={{
        border: `2px solid ${borderColor}`,
        borderRadius: 0,
        minWidth: 180,
        backgroundColor: bgColor,
        fontSize: 12,
      }}
    >
      {/* Header */}
      <Tooltip
        label={nodeInfo.description || nodeInfo.label}
        position="top"
        multiline
        w={260}
        withArrow
        openDelay={400}
      >
        <div
          style={{
            background: categoryColor,
            padding: '4px 10px',
            borderRadius: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <Text size="xs" fw={600} c="white">
            {nodeInfo.label}
          </Text>
          <Badge size="xs" variant="white" color={categoryColor}>
            {nodeInfo.category}
          </Badge>
        </div>
      </Tooltip>

      {/* Trace output */}
      {traceStep && traceStep.status === 'success' && (
        <div
          style={{
            padding: '4px 10px',
            background: 'rgba(0,0,0,0.03)',
            borderBottom: '1px solid var(--mantine-color-default-border)',
          }}
        >
          {traceInputEntries.length > 0 && (
            <Stack gap={0} mb={2}>
              <Text size="xs" fw={600} c="dimmed">
                Inputs
              </Text>
              <table
                style={{
                  width: '100%',
                  borderCollapse: 'collapse',
                  fontSize: 11,
                }}
              >
                <tbody>
                  {traceInputEntries.map(([key, value]) => (
                    <tr key={key}>
                      <td
                        style={{
                          color: 'var(--mantine-color-dimmed)',
                          paddingRight: 6,
                          verticalAlign: 'top',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {key}:
                      </td>
                      <td
                        style={{
                          fontFamily: '"JetBrains Mono", ui-monospace, monospace',
                          wordBreak: 'break-all',
                          maxWidth: 160,
                        }}
                      >
                        {formatTraceValue(value)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Stack>
          )}
          {traceOutputEntries(traceStep, nodeInfo).map(({ label, value }) => (
            <Text key={label ?? 'output'} size="xs" c="dimmed" truncate>
              <Text component="span" size="xs" fw={600} c="dimmed">
                {label ?? 'Output'}:{' '}
              </Text>
              {formatTraceValue(value)}
            </Text>
          ))}
        </div>
      )}
      {traceStep && traceStep.status === 'error' && traceStep.error && (
        <Text size="xs" c="red" px={10} py={4}>
          {traceStep.error}
        </Text>
      )}
      {traceStep && traceStep.status === 'skipped' && traceStep.skipReason && (
        <Text size="xs" c="dimmed" px={10} py={4}>
          Skipped: {SKIP_REASONS[traceStep.skipReason]}
        </Text>
      )}

      {/* Ports */}
      <div style={{ padding: '6px 10px', position: 'relative' }}>
        <Stack gap={2}>
          {nodeInfo.inputs.map((port) => (
            <Group key={port.id} gap={4} style={{ position: 'relative' }}>
              <Handle
                type="target"
                position={Position.Left}
                id={port.id}
                style={{
                  width: 10,
                  height: 10,
                  background: portTypeColors[port.type] || '#868e96',
                  border: '2px solid white',
                  left: -15,
                  top: 'auto',
                }}
              />
              <Tooltip label={`${port.type}`} position="left" withArrow>
                <Text size="xs" c="dimmed">
                  {port.label}
                </Text>
              </Tooltip>
            </Group>
          ))}
          {undeclaredInputs.map((port) => (
            <Group key={port} gap={4} style={{ position: 'relative' }}>
              <Handle
                type="target"
                position={Position.Left}
                id={port}
                style={{ ...UNDECLARED_PORT_STYLE, left: -15 }}
              />
              <Tooltip label={UNDECLARED_PORT_NOTE} position="left" withArrow>
                <Text size="xs" c="dimmed" fs="italic">
                  {port}
                </Text>
              </Tooltip>
            </Group>
          ))}
          {nodeInfo.outputs.map((port) => (
            <Group
              key={port.id}
              gap={4}
              justify="flex-end"
              style={{ position: 'relative' }}
            >
              <Tooltip label={`${port.type}`} position="right" withArrow>
                <Text size="xs" c="dimmed">
                  {port.label}
                </Text>
              </Tooltip>
              <Handle
                type="source"
                position={Position.Right}
                id={port.id}
                style={{
                  width: 10,
                  height: 10,
                  background: portTypeColors[port.type] || '#868e96',
                  border: '2px solid white',
                  right: -15,
                  top: 'auto',
                }}
              />
            </Group>
          ))}
          {undeclaredOutputs.map((port) => (
            <Group key={port} gap={4} justify="flex-end" style={{ position: 'relative' }}>
              <Tooltip label={UNDECLARED_PORT_NOTE} position="right" withArrow>
                <Text size="xs" c="dimmed" fs="italic">
                  {port}
                </Text>
              </Tooltip>
              <Handle
                type="source"
                position={Position.Right}
                id={port}
                style={{ ...UNDECLARED_PORT_STYLE, right: -15 }}
              />
            </Group>
          ))}
        </Stack>

        {/* Config preview */}
        {nodeInfo.configFields && nodeInfo.configFields.length > 0 && (
          <div
            style={{
              marginTop: 4,
              paddingTop: 4,
              borderTop: '1px solid var(--mantine-color-default-border)',
            }}
          >
            {nodeInfo.configFields.slice(0, 2).map((field) => {
              const val = (data as Record<string, unknown>)[field.key];
              if (val === undefined || val === null || val === '') return null;
              return (
                <Text key={field.key} size="xs" c="dimmed" truncate>
                  {field.label}:{' '}
                  {typeof val === 'object' ? JSON.stringify(val) : String(val)}
                </Text>
              );
            })}
          </div>
        )}
      </div>
    </Paper>
  );
}

export default memo(CustomNode);
