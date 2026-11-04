import type {
  BuilderExecutionResult,
  ExecutionContext,
  ExecutionResult,
  FailedNode,
  GraphEdge,
  GraphFailureCode,
  GraphNode,
  NodeGraph,
  RuleExecutionResult,
  TerminalResult,
  TraceStep,
} from './types.js';
import { getNodeDefinition } from './registry.js';
import { analyzeGraph } from './validate.js';
import { RegexTimeoutError } from './safe-regex.js';
import { toBool } from './coerce.js';
import {
  MAX_EXECUTION_MS,
  MAX_STRING_LENGTH,
  MAX_TOTAL_OUTPUT_LENGTH,
  MAX_TRACE_ARRAY_LENGTH,
  MAX_TRACE_STRING_LENGTH,
  REGEX_TIMEOUT_MS,
} from './limits.js';

type NodeStatus = 'executed' | 'inactive' | 'failed';

interface NodeState {
  status: NodeStatus;
  outputs: Record<string, unknown>;
  branchTaken?: string;
}

// An edge is active when its source ran and, for a branching node, the edge
// leaves the arm that was taken. A failure poisons everything downstream, so
// that no node ever runs on a value it did not receive.
function edgeStatus(edge: GraphEdge, source: NodeState): NodeStatus {
  if (source.status !== 'executed') return source.status;
  if (source.branchTaken !== undefined && edge.sourceHandle !== source.branchTaken) return 'inactive';
  return 'executed';
}

function readEdgeValue(edge: GraphEdge, source: NodeState): unknown {
  const { outputs } = source;
  const value = Object.hasOwn(outputs, edge.sourceHandle) ? outputs[edge.sourceHandle] : outputs.output;
  // A connected port is never undefined: nodes rely on that to tell "connected but empty" from "not connected".
  return value === undefined ? null : value;
}

// Decides whether a node runs. A port with edges from both arms of a branch
// counts as active when either arm is. Every connected port must be active,
// except on merge, which exists to join alternatives and needs just one.
function routeNode(node: GraphNode, incoming: GraphEdge[], states: Map<string, NodeState>): NodeStatus {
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

function gatherInputs(incoming: GraphEdge[], states: Map<string, NodeState>): Record<string, unknown> {
  // No prototype, so that a handle named "__proto__" is an ordinary key.
  const inputs: Record<string, unknown> = Object.create(null);
  const sources = new Map<string, string>();

  for (const edge of incoming) {
    const source = states.get(edge.source)!;
    if (edgeStatus(edge, source) !== 'executed') continue;

    const key = `${edge.source}\0${edge.sourceHandle}`;
    const previous = sources.get(edge.targetHandle);
    if (previous !== undefined && previous !== key) {
      throw new Error(`Input "${edge.targetHandle}" has more than one active connection`);
    }
    sources.set(edge.targetHandle, key);
    inputs[edge.targetHandle] = readEdgeValue(edge, source);
  }
  return inputs;
}

function charactersIn(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + charactersIn(item), value.length);
  return 0;
}

function assertOutputSize(outputs: Record<string, unknown>): number {
  let total = 0;
  for (const value of Object.values(outputs)) {
    const size = charactersIn(value);
    if (size > MAX_STRING_LENGTH) {
      throw new Error(`Output of ${size} characters exceeds the limit of ${MAX_STRING_LENGTH}`);
    }
    total += size;
  }
  return total;
}

function traceString(value: string): string {
  if (value.length <= MAX_TRACE_STRING_LENGTH) return value;
  let end = MAX_TRACE_STRING_LENGTH;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${value.slice(0, end)}… (${value.length} characters)`;
}

function traceValue(value: unknown): unknown {
  if (typeof value === 'string') return traceString(value);
  if (Array.isArray(value)) return value.slice(0, MAX_TRACE_ARRAY_LENGTH).map(traceValue);
  return value;
}

function traceRecord(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, traceValue(value)]));
}

function failure(
  code: GraphFailureCode,
  error: string,
  trace: TraceStep[],
  failedNodes: FailedNode[],
  wiredTerminals: ExecutionResult['wiredTerminals'],
): ExecutionResult {
  return { success: false, output: null, trace, error, errorCode: code, failedNodes, wiredTerminals };
}

// Never throws, whatever is stored as the graph. A failed node's dependents do
// not run, independent nodes still do so the trace shows as much as possible,
// and the graph as a whole reports failure with no output.
export function executeGraph(graph: NodeGraph, context: ExecutionContext): ExecutionResult {
  const trace: TraceStep[] = [];
  const failedNodes: FailedNode[] = [];
  const analysis = analyzeGraph(graph);
  if (!analysis.ok) {
    return failure('invalid_graph', analysis.issues.map(issue => issue.message).join('; '), trace, failedNodes, []);
  }

  const { nodes, incoming, order } = analysis.graph;
  const states = new Map<string, NodeState>();
  const terminals: TerminalResult[] = [];
  const wiredTerminals: ExecutionResult['wiredTerminals'] = [];
  for (const node of nodes.values()) {
    const terminal = getNodeDefinition(node.type)?.terminal;
    if (terminal && incoming.get(node.id)!.length > 0) wiredTerminals.push({ nodeId: node.id, type: terminal });
  }

  const startedAt = performance.now();
  let producedCharacters = 0;
  let timedOut = false;

  for (const nodeId of order) {
    const node = nodes.get(nodeId)!;
    const nodeType = node.type;
    const edges = incoming.get(nodeId)!;
    const elapsed = performance.now() - startedAt;

    if (elapsed > MAX_EXECUTION_MS) {
      return failure('timeout', `Graph execution exceeded ${MAX_EXECUTION_MS} ms`, trace, failedNodes, wiredTerminals);
    }

    const status = routeNode(node, edges, states);
    if (status !== 'executed') {
      states.set(nodeId, { status, outputs: {} });
      trace.push({
        nodeId, nodeType, inputs: {}, outputs: {}, status: 'skipped',
        skipReason: status === 'failed' ? 'upstream_error' : 'inactive_branch',
      });
      continue;
    }

    const definition = getNodeDefinition(nodeType);
    if (!definition) {
      const error = `Unknown node type: ${nodeType}`;
      states.set(nodeId, { status: 'failed', outputs: {} });
      failedNodes.push({ nodeId, nodeType, error });
      trace.push({ nodeId, nodeType, inputs: {}, outputs: {}, status: 'error', error });
      continue;
    }

    // A return node with no edges has nothing to report, and must not decide
    // the result of the graph. The exception is return_rule with an explicit
    // constant in its data.
    if (definition.terminal && edges.length === 0 && typeof node.data.pass !== 'boolean') {
      states.set(nodeId, { status: 'inactive', outputs: {} });
      trace.push({ nodeId, nodeType, inputs: {}, outputs: {}, status: 'skipped', skipReason: 'unwired_terminal' });
      continue;
    }

    let inputs: Record<string, unknown> = {};
    try {
      inputs = gatherInputs(edges, states);
      const outputs = definition.execute(node, inputs, context, {
        regexTimeoutMs: Math.min(REGEX_TIMEOUT_MS, MAX_EXECUTION_MS - elapsed),
      });
      producedCharacters += assertOutputSize(outputs);

      const state: NodeState = { status: 'executed', outputs };
      if (typeof outputs._branch === 'string') state.branchTaken = outputs._branch;
      states.set(nodeId, state);
      trace.push({ nodeId, nodeType, inputs: traceRecord(inputs), outputs: traceRecord(outputs), status: 'success' });

      if (definition.terminal) {
        terminals.push({
          nodeId,
          type: definition.terminal,
          output: outputs.output,
          message: outputs.message as string | undefined,
        });
      }
    } catch (err) {
      if (err instanceof RegexTimeoutError) timedOut = true;
      const error = err instanceof Error ? err.message : String(err);
      states.set(nodeId, { status: 'failed', outputs: {} });
      failedNodes.push({ nodeId, nodeType, error });
      trace.push({ nodeId, nodeType, inputs: traceRecord(inputs), outputs: {}, status: 'error', error });
    }

    if (producedCharacters > MAX_TOTAL_OUTPUT_LENGTH) {
      return failure(
        'limit_exceeded',
        `Graph produced more than ${MAX_TOTAL_OUTPUT_LENGTH} characters in total`,
        trace,
        failedNodes,
        wiredTerminals,
      );
    }
  }

  if (failedNodes.length > 0) {
    const first = failedNodes[0];
    return failure(timedOut ? 'timeout' : 'node_error', `${first.nodeType}: ${first.error}`, trace, failedNodes, wiredTerminals);
  }
  if (terminals.length > 1) {
    const ids = terminals.map(terminal => terminal.nodeId).join(', ');
    return failure('multiple_terminals', `More than one return node ran: ${ids}`, trace, failedNodes, wiredTerminals);
  }

  const terminal = terminals[0];
  return { success: true, output: terminal?.output ?? null, trace, failedNodes, terminal, wiredTerminals };
}

// The attributes an executed graph actually read. This lets the frontend
// surface per-field errors without the rule declaring an "owner" attribute.
function touchedAttributes(graph: NodeGraph, trace: TraceStep[]): string[] {
  // An empty trace may mean the graph is malformed, so nodes are only read when something ran.
  if (trace.length === 0) return [];
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const seen = new Set<string>();
  for (const step of trace) {
    if (step.status !== 'success' || step.nodeType !== 'attribute_input') continue;
    const identifier = nodes.get(step.nodeId)?.data?.attributeIdentifier;
    if (typeof identifier === 'string' && identifier !== '') seen.add(identifier);
  }
  return [...seen];
}

// Execute a rule graph. Status "error" means the rule could not be evaluated:
// that is neither a pass nor a fail, and pass is false only so that a caller
// looking at pass alone fails closed.
export function executeRule(graph: NodeGraph, context: ExecutionContext): RuleExecutionResult {
  const result = executeGraph(graph, context);
  const touched = touchedAttributes(graph, result.trace);

  const notEvaluated = (errorCode: GraphFailureCode, error: string): RuleExecutionResult => ({
    status: 'error',
    pass: false,
    message: error,
    error,
    errorCode,
    failedNodes: result.failedNodes,
    trace: result.trace,
    touchedAttributes: touched,
  });

  if (!result.success) return notEvaluated(result.errorCode!, result.error!);
  if (!result.terminal) return notEvaluated('no_terminal', 'Rule did not reach a Return (Rule) node');
  if (result.terminal.type !== 'rule') return notEvaluated('terminal_mismatch', 'A rule graph must end in a Return (Rule) node');

  const pass = toBool(result.terminal.output);
  return {
    status: pass ? 'pass' : 'fail',
    pass,
    message: result.terminal.message || undefined,
    failedNodes: [],
    trace: result.trace,
    touchedAttributes: touched,
  };
}

// Execute a builder graph. Status "ok" with a null value means the word
// legitimately has no value, because the taken branch has no return. Status
// "error" means the value is unknown, so stored values must be left alone.
export function executeBuilder(graph: NodeGraph, context: ExecutionContext): BuilderExecutionResult {
  const result = executeGraph(graph, context);

  const notEvaluated = (errorCode: GraphFailureCode, error: string): BuilderExecutionResult => ({
    status: 'error',
    value: null,
    error,
    errorCode,
    failedNodes: result.failedNodes,
    trace: result.trace,
  });

  if (!result.success) return notEvaluated(result.errorCode!, result.error!);

  if (!result.terminal) {
    if (!result.wiredTerminals.some(terminal => terminal.type === 'builder')) {
      return notEvaluated('no_terminal', 'Builder has no connected Return (Builder) node');
    }
    return { status: 'ok', value: null, failedNodes: [], trace: result.trace };
  }
  if (result.terminal.type !== 'builder') {
    return notEvaluated('terminal_mismatch', 'A builder graph must end in a Return (Builder) node');
  }

  return { status: 'ok', value: String(result.terminal.output), failedNodes: [], trace: result.trace };
}
