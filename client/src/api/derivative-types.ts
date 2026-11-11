import apiClient from '@/api/client';
import { seg } from '@/api/path';
import type { RegenerationStatus } from '@/api/words';

export interface DerivativeTypeDependency {
  derivativeTypeId: string;
  derivativeTypeName: string;
}

/**
 * A link between a derivative type and a library rule used for applicability.
 * `id` is the link id (not the rule id). The rule itself lives in the rules library.
 */
export interface ApplicabilityRuleLink {
  id: string;
  ruleId: string;
  ruleName: string;
  required: boolean;
  displayOrder: number;
  ruleEnabled: boolean;
  /** Present on a response to a change that regenerated derivatives. */
  regeneration?: RegenerationStatus;
}

export interface DerivativeType {
  id: string;
  projectId: string;
  name: string;
  identifier: string;
  required: boolean;
  builderId?: string | null;
  builderName?: string;
  displayOrder: number;
  applicabilityRules: ApplicabilityRuleLink[];
  dependencies: DerivativeTypeDependency[];
  createdAt: string;
  updatedAt: string;
  /** Present when the save regenerated derivatives. May still be running. */
  regeneration?: RegenerationStatus;
}

export interface CreateDerivativeTypeData {
  name: string;
  identifier: string;
  required?: boolean;
  builderId?: string;
  dependencies?: string[];
}

/** The identifier is fixed at creation. `builderId: null` clears the builder. */
export interface UpdateDerivativeTypeData {
  name?: string;
  required?: boolean;
  builderId?: string | null;
  dependencies?: string[];
}

export async function getDerivativeTypes(projectId: string) {
  const { data } = await apiClient.get<{ items: DerivativeType[] }>(
    `/projects/${seg(projectId)}/derivative-types`,
  );
  return data;
}

export async function createDerivativeType(
  projectId: string,
  payload: CreateDerivativeTypeData,
) {
  const { data } = await apiClient.post<DerivativeType>(
    `/projects/${seg(projectId)}/derivative-types`,
    payload,
  );
  return data;
}

export async function updateDerivativeType(
  projectId: string,
  id: string,
  payload: UpdateDerivativeTypeData,
) {
  const { data } = await apiClient.put<DerivativeType>(
    `/projects/${seg(projectId)}/derivative-types/${seg(id)}`,
    payload,
  );
  return data;
}

export async function deleteDerivativeType(projectId: string, id: string) {
  const { data } = await apiClient.delete<{ success: true; regeneration?: RegenerationStatus }>(
    `/projects/${seg(projectId)}/derivative-types/${seg(id)}`,
  );
  return data;
}

// ── Applicability rule links ─────────────────────────────────────────

export async function linkApplicabilityRule(
  projectId: string,
  dtId: string,
  payload: { ruleId: string; required?: boolean; displayOrder?: number },
) {
  const { data } = await apiClient.post<ApplicabilityRuleLink>(
    `/projects/${seg(projectId)}/derivative-types/${seg(dtId)}/applicability-rules`,
    payload,
  );
  return data;
}

export async function updateApplicabilityRuleLink(
  projectId: string,
  dtId: string,
  linkId: string,
  payload: { required?: boolean; displayOrder?: number },
) {
  const { data } = await apiClient.patch<ApplicabilityRuleLink>(
    `/projects/${seg(projectId)}/derivative-types/${seg(dtId)}/applicability-rules/${seg(linkId)}`,
    payload,
  );
  return data;
}

export async function unlinkApplicabilityRule(
  projectId: string,
  dtId: string,
  linkId: string,
) {
  const { data } = await apiClient.delete<{ success: true; regeneration?: RegenerationStatus }>(
    `/projects/${seg(projectId)}/derivative-types/${seg(dtId)}/applicability-rules/${seg(linkId)}`,
  );
  return data;
}

export async function reorderApplicabilityRules(
  projectId: string,
  dtId: string,
  linkIds: string[],
) {
  const { data } = await apiClient.put<{ success: true }>(
    `/projects/${seg(projectId)}/derivative-types/${seg(dtId)}/applicability-rules/order`,
    { linkIds },
  );
  return data;
}
