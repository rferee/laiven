import type { GraphEdge, GraphIssue, GraphNode, GraphValidationResult } from './types.js';
import { getNodeDefinition } from './registry.js';
import { MAX_EDGES, MAX_NODES } from './limits.js';
import { isVariadicHandle } from './coerce.js';
import { assertValidRegex } from './safe-regex.js';

const MAX_REPORTED_ISSUES = 20;
/** Node types whose executors read input_N handles besides their declared ports. */
const VARIADIC_NODE_TYPES = new Set(['and', 'or', 'concatenate']);
/** Undeclared ports that executors still read, because stored graphs may use them. */
const LEGACY_INPUTS: Record<string, string[]> = {
  return_builder: ['input'],
  merge: ['input'],
  length_compare: ['operator'],
};

export interface AnalyzedGraph {
  nodes: Map<string, GraphNode>;
  incoming: Map<string, GraphEdge[]>;
  order: string[];
}

export type GraphAnalysis =
  | { ok: true; graph: AnalyzedGraph }
  | { ok: false; issues: GraphIssue[] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/**
 * What a return node's executor needs to give a result. A return (rule) reads its Pass
 * input or a constant `pass` in its data. Its Message input alone is not enough.
 */
function terminalCanAnswer(node: GraphNode, edges: GraphEdge[]): boolean {
  if (node.type === 'return_rule') {
    return edges.some(edge => edge.targetHandle === 'pass') || typeof node.data.pass === 'boolean';
  }
  return edges.length > 0;
}

/** The checks both saving and running need. Works on untrusted JSON and never throws. */
export function analyzeGraph(graph: unknown): GraphAnalysis {
  const fail = (issue: GraphIssue): GraphAnalysis => ({ ok: false, issues: [issue] });

  if (!isObject(graph) || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    return fail({ code: 'invalid_shape', message: 'A graph needs a list of nodes and a list of edges' });
  }
  if (graph.nodes.length > MAX_NODES) {
    return fail({ code: 'too_large', message: `Graph has ${graph.nodes.length} nodes, the limit is ${MAX_NODES}` });
  }
  if (graph.edges.length > MAX_EDGES) {
    return fail({ code: 'too_large', message: `Graph has ${graph.edges.length} edges, the limit is ${MAX_EDGES}` });
  }

  const issues: GraphIssue[] = [];
  const nodes = new Map<string, GraphNode>();
  const incoming = new Map<string, GraphEdge[]>();
  const outgoing = new Map<string, string[]>();

  for (const raw of graph.nodes as unknown[]) {
    if (!isObject(raw) || !isId(raw.id) || !isId(raw.type) || (raw.data !== undefined && !isObject(raw.data))) {
      issues.push({ code: 'invalid_shape', message: 'A node needs an id, a type and an optional data object' });
      continue;
    }
    if (nodes.has(raw.id)) {
      issues.push({ code: 'duplicate_node_id', message: `Node id "${raw.id}" is used more than once`, nodeId: raw.id });
      continue;
    }
    nodes.set(raw.id, { ...(raw as unknown as GraphNode), data: (raw.data as Record<string, unknown>) ?? {} });
    incoming.set(raw.id, []);
    outgoing.set(raw.id, []);
  }

  for (const raw of graph.edges as unknown[]) {
    if (!isObject(raw) || !isId(raw.source) || !isId(raw.target) || !isId(raw.targetHandle)
      || (raw.sourceHandle !== undefined && raw.sourceHandle !== null && typeof raw.sourceHandle !== 'string')) {
      issues.push({ code: 'invalid_shape', message: 'An edge needs a source, a target and a target handle' });
      continue;
    }
    const edge = { ...raw, sourceHandle: raw.sourceHandle ?? 'output' } as unknown as GraphEdge;
    const missing = !nodes.has(edge.source) ? edge.source : !nodes.has(edge.target) ? edge.target : undefined;
    if (missing !== undefined) {
      issues.push({ code: 'dangling_edge', message: `An edge references missing node "${missing}"`, edgeId: edge.id });
      continue;
    }
    incoming.get(edge.target)!.push(edge);
    outgoing.get(edge.source)!.push(edge.target);
  }

  if (issues.length > 0) return { ok: false, issues: issues.slice(0, MAX_REPORTED_ISSUES) };

  const inDegree = new Map<string, number>();
  for (const [id, edges] of incoming) inDegree.set(id, edges.length);

  const order: string[] = [];
  for (const [id, degree] of inDegree) {
    if (degree === 0) order.push(id);
  }
  for (let i = 0; i < order.length; i++) {
    for (const next of outgoing.get(order[i])!) {
      const degree = inDegree.get(next)! - 1;
      inDegree.set(next, degree);
      if (degree === 0) order.push(next);
    }
  }
  if (order.length !== nodes.size) return fail({ code: 'cycle', message: 'Cycle detected in graph' });

  return { ok: true, graph: { nodes, incoming, order } };
}

/**
 * Full check for saving a graph: everything analyzeGraph rejects, plus unknown
 * node types, unknown ports and regexes that do not compile. Pass the kind to
 * also check return nodes.
 */
export function validateGraph(graph: unknown, options: { kind?: 'rule' | 'builder' } = {}): GraphValidationResult {
  const analysis = analyzeGraph(graph);
  if (!analysis.ok) return { valid: false, errors: analysis.issues, warnings: [] };

  const errors: GraphIssue[] = [];
  const warnings: GraphIssue[] = [];
  const { nodes, incoming } = analysis.graph;
  let answeringTerminals = 0;

  for (const node of nodes.values()) {
    const definition = getNodeDefinition(node.type);
    if (!definition) {
      errors.push({ code: 'unknown_node_type', message: `Unknown node type: ${node.type}`, nodeId: node.id });
      continue;
    }

    const edges = incoming.get(node.id)!;
    for (const edge of edges) {
      const declared = definition.inputs.some(port => port.id === edge.targetHandle)
        || LEGACY_INPUTS[node.type]?.includes(edge.targetHandle)
        || (VARIADIC_NODE_TYPES.has(node.type) && isVariadicHandle(edge.targetHandle));
      if (!declared) {
        errors.push({
          code: 'unknown_port',
          message: `${definition.label} has no input "${edge.targetHandle}"`,
          nodeId: node.id,
          edgeId: edge.id,
        });
      }
      const source = getNodeDefinition(nodes.get(edge.source)!.type);
      if (source && !source.outputs.some(port => port.id === edge.sourceHandle)) {
        errors.push({
          code: 'unknown_port',
          message: `${source.label} has no output "${edge.sourceHandle}"`,
          nodeId: edge.source,
          edgeId: edge.id,
        });
      }
    }

    for (const field of definition.configFields ?? []) {
      if (field.type !== 'regex' || edges.some(edge => edge.targetHandle === field.key)) continue;
      try {
        assertValidRegex(String(node.data[field.key] ?? ''), String(node.data.flags ?? ''));
      } catch (err) {
        errors.push({ code: 'invalid_regex', message: (err as Error).message, nodeId: node.id });
      }
    }

    if (definition.terminal) {
      if (options.kind && definition.terminal !== options.kind) {
        errors.push({
          code: 'terminal_mismatch',
          message: `${definition.label} cannot end a ${options.kind} graph`,
          nodeId: node.id,
        });
      }
      if (terminalCanAnswer(node, edges)) {
        answeringTerminals++;
      } else if (edges.length > 0) {
        warnings.push({
          code: 'unwired_pass',
          message: `${definition.label} has no Pass connection, so the rule reports an error when this node runs`,
          nodeId: node.id,
        });
      } else {
        warnings.push({
          code: 'unwired_terminal',
          message: `${definition.label} has no incoming edge and is ignored`,
          nodeId: node.id,
        });
      }
    }
  }

  if (options.kind && answeringTerminals === 0) {
    warnings.push({ code: 'missing_terminal', message: `No connected return node: this ${options.kind} cannot produce a result` });
  }

  return { valid: errors.length === 0, errors: errors.slice(0, MAX_REPORTED_ISSUES), warnings };
}
