import apiClient from '@/api/client';
import { seg } from '@/api/path';
import type { RegenerationStatus } from '@/api/words';
import type { NodeGraph, TraceStep } from '@/node-editor/types';
import { getApiErrorStatus } from '@/utils/errors';

export type RuleGraph = NodeGraph;

export interface RuleUsageWordLink {
  linkId: string;
  required: boolean;
  displayOrder: number;
}

export interface RuleUsageDerivative {
  id: string;
  name: string;
  required: boolean;
  displayOrder: number;
}

export interface RuleUsage {
  asWordRule: RuleUsageWordLink | null;
  derivativeTypes: RuleUsageDerivative[];
}

/** A problem that doesn't stop a graph from being saved. */
export interface GraphWarning {
  code: string;
  message: string;
  nodeId?: string;
}

export interface Rule {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  graph: RuleGraph;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  usage: RuleUsage;
  /** Present when the save included a graph. */
  graphWarnings?: GraphWarning[];
  /** Present when the save regenerated derivatives. May still be running. */
  regeneration?: RegenerationStatus;
}

export interface CreateRuleData {
  name: string;
  description?: string | null;
  enabled?: boolean;
  graph: RuleGraph;
}

export interface UpdateRuleData {
  name?: string;
  description?: string | null;
  enabled?: boolean;
  graph?: RuleGraph;
  /** The `updatedAt` this edit started from: if the rule has changed since, the save is a 409 GRAPH_CHANGED. */
  expectedUpdatedAt?: string;
}

export interface RuleTestInput {
  attributeValues: Record<string, unknown>;
  derivativeValues?: Record<string, string | null>;
  /** Runs this graph, such as unsaved editor content, instead of the stored one. */
  graph?: RuleGraph;
}

export interface RuleTestResult {
  /** 'error' means the rule could not run: neither a pass nor a fail. */
  status: 'pass' | 'fail' | 'error';
  pass: boolean;
  error?: string;
  errorCode?: string;
  message?: string;
  trace: TraceStep[];
  touchedAttributes?: string[];
}

export async function getRules(projectId: string) {
  const { data } = await apiClient.get<{ items: Rule[] }>(
    `/projects/${seg(projectId)}/rules`,
  );
  return data;
}

export async function createRule(projectId: string, payload: CreateRuleData) {
  const { data } = await apiClient.post<Rule>(
    `/projects/${seg(projectId)}/rules`,
    payload,
  );
  return data;
}

export async function getRule(projectId: string, id: string) {
  const { data } = await apiClient.get<Rule>(
    `/projects/${seg(projectId)}/rules/${seg(id)}`,
  );
  return data;
}

export async function updateRule(projectId: string, id: string, payload: UpdateRuleData) {
  const { data } = await apiClient.put<Rule>(
    `/projects/${seg(projectId)}/rules/${seg(id)}`,
    payload,
  );
  return data;
}

export async function deleteRule(projectId: string, id: string) {
  const { data } = await apiClient.delete<{ success: true; regeneration?: RegenerationStatus }>(
    `/projects/${seg(projectId)}/rules/${seg(id)}`,
  );
  return data;
}

/**
 * Creates a rule and links it, which are two requests. Such a rule has no graph yet,
 * so it starts disabled: it can't block word saves or decide derivatives until someone
 * finishes it and enables it.
 *
 * A failed link removes the new rule again, so a retry starts clean and no orphan stays
 * in the library. If that removal fails too, the rule is left in `leftover` so the next
 * attempt links it instead of creating another, unless it turns out to be gone: a removal
 * can succeed with its response lost. The original error is what is thrown.
 */
export async function createAndLinkRule(
  projectId: string,
  payload: CreateRuleData,
  link: (ruleId: string) => Promise<unknown>,
  leftover: { current: Rule | null } = { current: null },
): Promise<Rule> {
  if (leftover.current && leftover.current.name !== payload.name) {
    await deleteRule(projectId, leftover.current.id).catch(() => undefined);
    leftover.current = null;
  }
  if (leftover.current) {
    const stillThere = await getRule(projectId, leftover.current.id).then(
      () => true,
      (err: unknown) => {
        if (getApiErrorStatus(err) === 404) return false;
        throw err;
      },
    );
    if (!stillThere) leftover.current = null;
  }
  const rule = leftover.current ?? (await createRule(projectId, { ...payload, enabled: false }));
  try {
    await link(rule.id);
    leftover.current = null;
    return rule;
  } catch (err) {
    try {
      await deleteRule(projectId, rule.id);
      leftover.current = null;
    } catch (deleteErr) {
      leftover.current = getApiErrorStatus(deleteErr) === 404 ? null : rule;
    }
    throw err;
  }
}

export async function testRule(projectId: string, id: string, input: RuleTestInput) {
  const { data } = await apiClient.post<RuleTestResult>(
    `/projects/${seg(projectId)}/rules/${seg(id)}/test`,
    input,
  );
  return data;
}

