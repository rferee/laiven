import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { Button, Center, Loader, Stack, Text, Title } from '@mantine/core';
import { useAuth, useSessionState } from '@/hooks/useAuth';
import { getApiErrorMessage } from '@/utils/errors';
import { loginPath } from '@/utils/navigation';

interface ProtectedRouteProps {
  children?: React.ReactNode;
  requireAdmin?: boolean;
}

export default function ProtectedRoute({ children, requireAdmin = false }: ProtectedRouteProps) {
  const { user, isLoading, isAuthenticated, isError, error, refetch } = useAuth();
  const { expired } = useSessionState();
  const location = useLocation();

  if (isLoading) {
    return (
      <Center h="100vh">
        <Loader size="lg" color="atlantis" />
      </Center>
    );
  }

  // An outage isn't a sign-out: no redirect, so the URL is still here when it ends.
  if (isError) {
    return (
      <Center h="100vh" p="lg">
        <Stack align="center" gap="sm" maw={420}>
          <Title order={3} ta="center">
            Laiven is not available
          </Title>
          <Text c="dimmed" size="sm" ta="center">
            {getApiErrorMessage(error, 'The server is not responding. This page will retry on its own.')}
          </Text>
          <Button onClick={() => refetch()}>Try again</Button>
        </Stack>
      </Center>
    );
  }

  if (!isAuthenticated && !expired) {
    return <Navigate to={loginPath(`${location.pathname}${location.search}`)} replace />;
  }

  // While the session is expired, the page stays mounted under the sign-in dialog.
  if (isAuthenticated && requireAdmin && user?.role !== 'instance_admin') {
    return <Navigate to="/" replace />;
  }

  return children ? <>{children}</> : <Outlet />;
}
