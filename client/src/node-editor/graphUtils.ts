import type { Edge, Node } from '@xyflow/react';
import type { NodeGraph, NodeTypeInfo, TraceStep, EditorMode } from './types';

export const DRAG_MIME_TYPE = 'application/laiven-node';

/** Brand colours for the editor, so they aren't repeated per component. */
export const TRACE_COLORS: Record<TraceStep['status'], { border: string; background: string; badge: string }> = {
  success: { border: '#97d47d', background: 'rgba(151, 212, 125, 0.08)', badge: 'elven' },
  error: { border: '#e56767', background: 'rgba(229, 103, 103, 0.08)', badge: 'dragon' },
  skipped: { border: '#868e96', background: 'rgba(134, 142, 150, 0.05)', badge: 'gray' },
};

const CATEGORY_COLORS: Record<string, string> = {
  Input: '#8880F0',
  Condition: '#E89768',
  Transform: '#97d47d',
  'Flow Control': '#8880F0',
  Logic: '#e56767',
};

/** The server names categories, so one it adds later gets the neutral colour. */
export function categoryColor(category: string): string {
  return CATEGORY_COLORS[category] ?? '#868e96';
}

export function formatTraceValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * A step's outputs by port, without the engine's own `_` keys. A node with one
 * output comes back without a label, since the value needs none.
 */
export function traceOutputEntries(
  step: TraceStep,
  info: NodeTypeInfo | undefined,
): Array<{ label: string | null; value: unknown }> {
  const entries = Object.entries(step.outputs ?? {}).filter(([key]) => !key.startsWith('_'));
  if (entries.length === 1 && (info?.outputs.length ?? 0) <= 1) {
    return [{ label: null, value: entries[0][1] }];
  }
  return entries.map(([key, value]) => ({
    label: info?.outputs.find((port) => port.id === key)?.label ?? key,
    value,
  }));
}

export const SKIP_REASONS: Record<NonNullable<TraceStep['skipReason']>, string> = {
  inactive_branch: 'On a branch that was not taken',
  upstream_error: 'A node before it failed',
  unwired_terminal: 'Nothing is connected to it',
};

/** The graph as it is saved: no selection, measurements or `_` display keys. */
export function serializeGraph(nodes: Node[], edges: Edge[]): NodeGraph {
  return {
    nodes: nodes.map((n) => ({
      id: n.id,
      type: n.type ?? '',
      position: n.position,
      data: Object.fromEntries(Object.entries(n.data ?? {}).filter(([k]) => !k.startsWith('_'))),
    })),
    // A stored edge with no source handle means the output port, on the server too, which
    // reports it if the node has none. An empty handle would be refused on any node.
    edges: edges.map((e) => ({
      id: e.id,
      source: e.source,
      sourceHandle: e.sourceHandle ?? 'output',
      target: e.target,
      targetHandle: e.targetHandle ?? '',
    })),
  };
}

/**
 * Sorted keys, because the database stores graphs as jsonb and hands keys back in its own
 * order: the same graph must give the same text before and after a trip to the server.
 */
export function graphFingerprint(graph: NodeGraph): string {
  return JSON.stringify(graph, (_key, value: unknown) =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  );
}

/** Same as graphFingerprint, but moving a node doesn't change it: results still apply. */
export function logicFingerprint(graph: NodeGraph): string {
  return JSON.stringify({
    nodes: graph.nodes.map(({ id, type, data }) => ({ id, type, data })),
    edges: graph.edges,
  });
}

function newNodeId(): string {
  // randomUUID only exists on secure origins, and self-hosted installs may run on plain HTTP.
  const unique =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `node-${unique}`;
}

export function createGraphNode(info: NodeTypeInfo, position: { x: number; y: number }): Node {
  const data: Record<string, unknown> = {};
  for (const field of info.configFields ?? []) {
    if (field.default !== undefined) data[field.key] = field.default;
    if (field.type === 'literal' && field.options?.length) data.valueType = field.options[0];
  }
  return { id: newNodeId(), type: info.type, position, data };
}

/** Would an edge from source to target close a loop? The server refuses cycles on save. */
export function wouldCreateCycle(source: string, target: string, edges: Edge[]): boolean {
  if (source === target) return true;
  const seen = new Set<string>();
  const pending = [target];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current === source) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const edge of edges) {
      if (edge.source === current) pending.push(edge.target);
    }
  }
  return false;
}

/**
 * Can this graph give an answer? A rule's return node needs its Pass input connected, or a
 * constant `pass` in a stored graph; a Message alone isn't enough. A builder's needs any
 * connection. Mirrors the server's `terminalCanAnswer`. Without a registry only an empty
 * graph is known to fail, and the server still has the last word.
 */
export function hasConnectedTerminal(
  graph:
    | {
        nodes?: Array<{ id: string; type: string; data?: Record<string, unknown> }>;
        edges?: Array<{ target: string; targetHandle?: string | null }>;
      }
    | null
    | undefined,
  mode: EditorMode,
  getNodeTypeInfo: (type: string) => NodeTypeInfo | undefined,
  registryLoaded: boolean,
): boolean {
  const nodes = graph?.nodes ?? [];
  if (nodes.length === 0) return false;
  if (!registryLoaded) return true;
  const edges = graph?.edges ?? [];
  return nodes.some((node) => {
    if (getNodeTypeInfo(node.type)?.terminal !== mode) return false;
    const incoming = edges.filter((edge) => edge.target === node.id);
    if (mode === 'builder') return incoming.length > 0;
    return incoming.some((edge) => edge.targetHandle === 'pass') || typeof node.data?.pass === 'boolean';
  });
}
