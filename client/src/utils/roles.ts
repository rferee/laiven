/** The one place that names and colours instance and project roles. */

export type ProjectRole = 'project_admin' | 'editor' | 'viewer';
export type InstanceRole = 'instance_admin' | 'user';

const PROJECT_ROLES: Record<ProjectRole, { label: string; color: string }> = {
  project_admin: { label: 'Project Admin', color: 'atlantis' },
  editor: { label: 'Editor', color: 'elven' },
  viewer: { label: 'Viewer', color: 'gray' },
};

const INSTANCE_ROLES: Record<InstanceRole, { label: string; color: string }> = {
  instance_admin: { label: 'Instance Admin', color: 'atlantis' },
  user: { label: 'User', color: 'gray' },
};

function toOptions<T extends string>(roles: Record<T, { label: string }>) {
  return (Object.keys(roles) as T[]).map((value) => ({ value, label: roles[value].label }));
}

export const PROJECT_ROLE_OPTIONS = toOptions(PROJECT_ROLES);
export const INSTANCE_ROLE_OPTIONS = toOptions(INSTANCE_ROLES);

const PROJECT_ROLE_RANK: Record<ProjectRole, number> = { viewer: 0, editor: 1, project_admin: 2 };

/** Whether project role `role` allows more than `other`. False when either is unknown. */
export function isRoleAbove(role: string | null | undefined, other: string | null | undefined): boolean {
  const a = PROJECT_ROLE_RANK[role as ProjectRole];
  const b = PROJECT_ROLE_RANK[other as ProjectRole];
  return a !== undefined && b !== undefined && a > b;
}

// A role this client doesn't know shows as itself rather than as something it isn't.
export function projectRoleLabel(role: string): string {
  return PROJECT_ROLES[role as ProjectRole]?.label ?? role;
}

export function projectRoleColor(role: string): string {
  return PROJECT_ROLES[role as ProjectRole]?.color ?? 'gray';
}

export function instanceRoleLabel(role: string): string {
  return INSTANCE_ROLES[role as InstanceRole]?.label ?? role;
}

export function instanceRoleColor(role: string): string {
  return INSTANCE_ROLES[role as InstanceRole]?.color ?? 'gray';
}
