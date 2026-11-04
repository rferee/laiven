import type { GraphEdge, GraphNode } from './types.js';

export type NodeStatus = 'executed' | 'inactive' | 'failed';

export interface NodeState {
  status: NodeStatus;
  outputs: Record<string, unknown>;
  branchTaken?: string;
}

// An edge is active when its source ran and, for a branching node, the edge
// leaves the arm that was taken. A failure poisons everything downstream, so
// that no node ever runs on a value it did not receive.
export function edgeStatus(edge: GraphEdge, source: NodeState): NodeStatus {
  if (source.status !== 'executed') return source.status;
  if (source.branchTaken !== undefined && edge.sourceHandle !== source.branchTaken) return 'inactive';
  return 'executed';
}

// Decides whether a node runs. A port with edges from both arms of a branch
// counts as active when either arm is. Every connected port must be active,
// except on merge, which exists to join alternatives and needs just one.
export function routeNode(node: GraphNode, incoming: GraphEdge[], states: Map<string, NodeState>): NodeStatus {
  if (incoming.length === 0) return 'executed';

  const activeByPort = new Map<string, boolean>();
  for (const edge of incoming) {
    const status = edgeStatus(edge, states.get(edge.source)!);
    if (status === 'failed') return 'failed';
    activeByPort.set(edge.targetHandle, (activeByPort.get(edge.targetHandle) ?? false) || status === 'executed');
  }

  const active = [...activeByPort.values()];
  const runs = node.type === 'merge' ? active.some(Boolean) : active.every(Boolean);
  return runs ? 'executed' : 'inactive';
}
