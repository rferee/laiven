export interface NodeGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface GraphNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: Record<string, unknown>;
}

export interface GraphEdge {
  id: string;
  source: string;
  sourceHandle: string;
  target: string;
  targetHandle: string;
}

export interface TraceStep {
  nodeId: string;
  nodeType: string;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
  status: 'success' | 'error' | 'skipped';
  error?: string;
  /** Why a step was skipped: a branch not taken, an upstream failure, or a return node with no edges. */
  skipReason?: 'inactive_branch' | 'upstream_error' | 'unwired_terminal';
}

export type EditorMode = 'rule' | 'builder';

export interface NodeCategory {
  name: string;
  nodes: NodeTypeInfo[];
}

export interface NodeTypeInfo {
  type: string;
  label: string;
  category: string;
  description: string;
  inputs: PortInfo[];
  outputs: PortInfo[];
  configFields?: ConfigField[];
  /** Marks a return node and the kind of graph it ends. */
  terminal?: EditorMode;
}

export interface PortInfo {
  id: string;
  label: string;
  type: 'string' | 'boolean' | 'number' | 'any' | 'array';
}

export interface ConfigField {
  key: string;
  label: string;
  type: 'text' | 'number' | 'boolean' | 'select' | 'map' | 'attribute' | 'variable' | 'regex' | 'literal';
  options?: string[];
  description?: string;
  /** Value a new node starts with. Stored graphs are never filled in with it. */
  default?: string | number | boolean;
  /** What a field that was never set means to the engine. */
  unsetLabel?: string;
}
