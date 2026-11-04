import { useQuery } from '@tanstack/react-query';
import { getProject } from '@/api/projects';

/**
 * The signed-in user's role in a project, for hiding what the server would refuse.
 * While unknown the controls stay, since the server enforces this either way and a
 * failed load shouldn't turn an admin's pages read-only.
 */
export function useProjectRole(projectId: string | undefined) {
  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => getProject(projectId!),
    enabled: !!projectId,
  });

  const role = project?.role;
  return {
    role,
    /** Configuration, rules and builders are all project_admin writes. */
    canAdminister: role === undefined || role === 'project_admin',
  };
}
