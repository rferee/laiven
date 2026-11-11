import apiClient from '@/api/client';
import { seg } from '@/api/path';

export interface Project {
  id: string;
  name: string;
  description: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  role?: string;
  /** Only in the project list: live words, and the last change to the project, a word or its configuration. */
  wordCount?: number;
  lastActivityAt?: string;
}

export interface ProjectMember {
  userId: string;
  role: 'project_admin' | 'editor' | 'viewer';
  email: string;
  displayName: string;
  joinedAt: string;
}

export interface MemberCandidate {
  id: string;
  email: string;
  displayName: string;
}

export interface CreateProjectData {
  name: string;
  description?: string;
}

export interface UpdateProjectData {
  name?: string;
  description?: string | null;
}

export interface AddMemberData {
  userId: string;
  role: 'project_admin' | 'editor' | 'viewer';
}

export async function getProjects(): Promise<{ items: Project[] }> {
  const { data } = await apiClient.get('/projects');
  return data;
}

export async function getProject(id: string): Promise<Project> {
  const { data } = await apiClient.get(`/projects/${seg(id)}`);
  return data;
}

export async function createProject(projectData: CreateProjectData): Promise<Project> {
  const { data } = await apiClient.post('/projects', projectData);
  return data;
}

export async function updateProject(id: string, projectData: UpdateProjectData): Promise<Project> {
  const { data } = await apiClient.patch(`/projects/${seg(id)}`, projectData);
  return data;
}

export async function deleteProject(id: string): Promise<void> {
  await apiClient.delete(`/projects/${seg(id)}`);
}

export async function getProjectMembers(id: string): Promise<{ items: ProjectMember[] }> {
  const { data } = await apiClient.get(`/projects/${seg(id)}/members`);
  return data;
}

// `search` needs at least 2 characters; project admins can't list all users.
export async function searchMemberCandidates(projectId: string, search: string): Promise<{ items: MemberCandidate[] }> {
  const { data } = await apiClient.get(`/projects/${seg(projectId)}/member-candidates`, { params: { search } });
  return data;
}

export async function addProjectMember(projectId: string, memberData: AddMemberData): Promise<ProjectMember> {
  const { data } = await apiClient.post(`/projects/${seg(projectId)}/members`, memberData);
  return data;
}

export async function updateMemberRole(
  projectId: string,
  userId: string,
  role: 'project_admin' | 'editor' | 'viewer',
): Promise<ProjectMember> {
  const { data } = await apiClient.patch(`/projects/${seg(projectId)}/members/${seg(userId)}`, { role });
  return data;
}

export async function removeMember(projectId: string, userId: string): Promise<void> {
  await apiClient.delete(`/projects/${seg(projectId)}/members/${seg(userId)}`);
}
