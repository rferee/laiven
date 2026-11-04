import type { GraphEdge, GraphIssue, GraphNode, GraphValidationResult } from './types.js';
import { getNodeDefinition } from './registry.js';
import { MAX_EDGES, MAX_NODES } from './limits.js';
import { isVariadicHandle } from './coerce.js';
import { assertValidRegex } from './safe-regex.js';
import { routeNode, type NodeState } from './routing.js';

const MAX_REPORTED_ISSUES = 20;
/** Branch outcome combinations times nodes that one overlap check may walk through. */
const MAX_ROUTING_STEPS = 200_000;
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

interface BranchDecision {
  /** If Branch nodes with the same question always take the same arm, or opposite ones when inverted differs. */
  question: string;
  inverted: boolean;
}

/** Null when the condition is not connected: the executor reads that as false. */
function branchDecision(branch: GraphNode, { nodes, incoming }: AnalyzedGraph): BranchDecision | null {
  const edgesInto = (id: string, port: string) => incoming.get(id)!.filter(edge => edge.targetHandle === port);

  const condition = edgesInto(branch.id, 'condition');
  if (condition.length === 0) return null;
  if (condition.length > 1) return { question: branch.id, inverted: false };

  let [edge] = condition;
  let inverted = false;
  while (nodes.get(edge.source)!.type === 'not') {
    const input = edgesInto(edge.source, 'input');
    if (input.length !== 1) break;
    [edge] = input;
    inverted = !inverted;
  }
  return { question: `${edge.source}\0${edge.sourceHandle}`, inverted };
}

/**
 * Finds return nodes that run together, which the executor reports as multiple_terminals.
 * It routes the graph the way the executor does, under every combination of branch
 * outcomes, treating conditions as independent unless they read the same value.
 *
 * That gives two different answers. When one return's runs are all among another's, no
 * data can separate them: it is an error whenever the first one runs. Otherwise the
 * returns share a combination the data may rule out: type = "verb" and type = "noun" are
 * separate conditions to this check and exclusive in reality, so that is only a warning.
 *
 * A graph with too many combinations is not checked. It still fails closed when it runs.
 */
function findTerminalOverlaps(terminals: GraphNode[], graph: AnalyzedGraph, kind: string): GraphIssue[] {
  if (terminals.length < 2) return [];
  const { nodes, incoming, order } = graph;

  const upstream = new Set<string>();
  const pending = terminals.map(terminal => terminal.id);
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (upstream.has(id)) continue;
    upstream.add(id);
    pending.push(...incoming.get(id)!.map(edge => edge.source));
  }
  const steps = order.filter(id => upstream.has(id)).map(id => nodes.get(id)!);

  const decisions = new Map<string, BranchDecision | null>();
  const questions = new Map<string, number>();
  for (const node of steps) {
    if (node.type !== 'if_branch') continue;
    const decision = branchDecision(node, graph);
    decisions.set(node.id, decision);
    if (decision && !questions.has(decision.question)) questions.set(decision.question, questions.size);
  }
  const combinations = 2 ** questions.size;
  if (combinations * steps.length > MAX_ROUTING_STEPS) return [];

  const runsUnder = new Map<string, Set<number>>(terminals.map(terminal => [terminal.id, new Set<number>()]));
  const states = new Map<string, NodeState>();
  for (let combination = 0; combination < combinations; combination++) {
    for (const node of steps) {
      const state: NodeState = { status: routeNode(node, incoming.get(node.id)!, states), outputs: {} };
      const decision = decisions.get(node.id);
      if (decision !== undefined) {
        const taken = decision !== null && (((combination >> questions.get(decision.question)!) & 1) === 1) !== decision.inverted;
        state.branchTaken = taken ? 'true' : 'false';
      }
      states.set(node.id, state);
      if (state.status === 'executed') runsUnder.get(node.id)?.add(combination);
    }
  }

  let certain: GraphIssue | undefined;
  let possible: GraphIssue | undefined;
  for (let i = 0; i < terminals.length && !(certain && possible); i++) {
    const a = runsUnder.get(terminals[i].id)!;
    for (let j = i + 1; j < terminals.length && !(certain && possible); j++) {
      const b = runsUnder.get(terminals[j].id)!;
      const shared = [...a].filter(combination => b.has(combination)).length;
      if (shared === 0) continue;

      const covered = shared === a.size ? terminals[i] : shared === b.size ? terminals[j] : undefined;
      if (covered) {
        certain ??= {
          code: 'multiple_terminals',
          message: `Whenever this return node runs another one runs too, so this ${kind} reports an error. Put them on different arms of an If / Branch`,
          nodeId: covered.id,
        };
      } else {
        possible ??= {
          code: 'possible_multiple_terminals',
          message: `This return node and another one run together if both their conditions hold, and this ${kind} then reports an error`,
          nodeId: terminals[i].id,
        };
      }
    }
  }
  return [certain, possible].filter((issue): issue is GraphIssue => issue !== undefined);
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
  const answeringTerminals: GraphNode[] = [];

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
        answeringTerminals.push(node);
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

  if (options.kind && answeringTerminals.length === 0) {
    warnings.push({ code: 'missing_terminal', message: `No connected return node: this ${options.kind} cannot produce a result` });
  }
  if (errors.length === 0) warnings.push(...findTerminalOverlaps(answeringTerminals, analysis.graph, options.kind ?? 'graph'));

  return { valid: errors.length === 0, errors: errors.slice(0, MAX_REPORTED_ISSUES), warnings };
}
