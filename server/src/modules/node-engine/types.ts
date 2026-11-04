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

export interface VariableContext {
  kind: 'constant' | 'array';
  dataType: string;
  items: unknown[];
}

export interface ExecutionContext {
  attributeValues: Record<string, unknown>;
  derivativeValues?: Record<string, string | null>;
  variables?: Record<string, VariableContext>;
}

export interface NodeOutput {
  [handle: string]: unknown;
}

export interface TraceStep {
  nodeId: string;
  nodeType: string;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
  status: 'success' | 'error' | 'skipped';
  error?: string;
  /** Why a step was skipped: a non-taken branch, an upstream failure, or a return node with no edges. */
  skipReason?: 'inactive_branch' | 'upstream_error' | 'unwired_terminal';
}

/** Why a graph could not be evaluated. */
export type GraphFailureCode =
  | 'invalid_graph'       // malformed, too large, dangling edges, cycle
  | 'node_error'          // at least one node threw or has an unknown type
  | 'timeout'             // regex or whole-execution time budget ran out
  | 'limit_exceeded'      // total output budget ran out
  | 'multiple_terminals'  // more than one return node ran
  | 'no_terminal'         // nothing to read a result from
  | 'terminal_mismatch';  // a builder return in a rule graph, or the other way round

export interface FailedNode {
  nodeId: string;
  nodeType: string;
  error: string;
}

export interface TerminalResult {
  nodeId: string;
  type: 'rule' | 'builder';
  output: unknown;
  message?: string;
}

export interface ExecutionResult {
  /** False when the graph could not be evaluated. The result then holds no usable output. */
  success: boolean;
  /** The output of the return node that ran. Null when none ran or on failure, never an intermediate value. */
  output: unknown;
  trace: TraceStep[];
  /** Set exactly when success is false. */
  error?: string;
  errorCode?: GraphFailureCode;
  failedNodes: FailedNode[];
  terminal?: TerminalResult;
  /** Return nodes that have an incoming edge, whether or not they ran. */
  wiredTerminals: Array<{ nodeId: string; type: 'rule' | 'builder' }>;
}

/** Result of a rule graph. Check status: pass is false both for "fail" and for "error". */
export interface RuleExecutionResult {
  status: 'pass' | 'fail' | 'error';
  pass: boolean;
  /** The return node's message, or the reason when status is "error". */
  message?: string;
  error?: string;
  errorCode?: GraphFailureCode;
  failedNodes: FailedNode[];
  trace: TraceStep[];
  touchedAttributes: string[];
}

/** Result of a builder graph. A null value is only a real "no value" when status is "ok". */
export interface BuilderExecutionResult {
  status: 'ok' | 'error';
  value: string | null;
  error?: string;
  errorCode?: GraphFailureCode;
  failedNodes: FailedNode[];
  trace: TraceStep[];
}

/** Per-execution services passed to node executors. */
export interface NodeRuntime {
  /** Time a regex call may still take in this execution. */
  regexTimeoutMs: number;
}

export type NodeExecutor = (
  node: GraphNode,
  inputs: Record<string, unknown>,
  context: ExecutionContext,
  runtime?: NodeRuntime,
) => NodeOutput;

/** Port type informs the UI which colour/shape to render and which values
 * are compatible when wiring edges. */
export type PortType = 'string' | 'boolean' | 'number' | 'any' | 'array';

export interface PortInfo {
  id: string;
  label: string;
  type: PortType;
}

/** A configuration field lives on the node itself (not on an input port),
 * and is edited in the node inspector. */
export interface ConfigField {
  key: string;
  label: string;
  type: 'text' | 'number' | 'boolean' | 'select' | 'map' | 'attribute' | 'variable' | 'regex' | 'literal';
  options?: string[];
  description?: string;
  /** Value a new node starts with. Stored graphs are never filled in with it. */
  default?: string | number | boolean;
  /** What a field that was never set means to the engine, as shown in the inspector. */
  unsetLabel?: string;
}

/** Self-contained definition of a node type: metadata + executor.
 * Drop a new definition into the nodes/ registry and it's immediately
 * available in the API, the palette and the executor. */
export interface NodeDefinition {
  type: string;
  label: string;
  category: string;
  description: string;
  inputs: PortInfo[];
  outputs: PortInfo[];
  configFields?: ConfigField[];
  /** Marks a return node and the kind of graph it ends. */
  terminal?: 'rule' | 'builder';
  execute: NodeExecutor;
}

/** The JSON-serializable form exposed via GET /api/v1/node-types —
 * excludes the execute function which can't cross the network. */
export type NodeDefinitionPublic = Omit<NodeDefinition, 'execute'>;

export type GraphIssueCode =
  | 'invalid_shape'
  | 'too_large'
  | 'duplicate_node_id'
  | 'dangling_edge'
  | 'cycle'
  | 'unknown_node_type'
  | 'unknown_port'
  | 'invalid_regex'
  | 'missing_terminal'
  | 'unwired_terminal'
  | 'unwired_pass'
  | 'multiple_terminals'
  | 'possible_multiple_terminals'
  | 'invalid_reference'
  | 'terminal_mismatch';

export interface GraphIssue {
  code: GraphIssueCode;
  message: string;
  nodeId?: string;
  edgeId?: string;
}

export interface GraphValidationResult {
  valid: boolean;
  /** Reasons to reject the graph. */
  errors: GraphIssue[];
  /** Saveable, but the graph reports an error until it is finished. */
  warnings: GraphIssue[];
}
