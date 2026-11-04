import { Suspense, useEffect, useState } from 'react';
import { Link, Outlet, useParams, useNavigate, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  AppShell,
  Group,
  Text,
  Title,
  NavLink,
  Divider,
  Breadcrumbs,
  Anchor,
  Loader,
  Center,
  Box,
  Collapse,
  Burger,
  Button,
  Stack,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import {
  IconSearch,
  IconSettings,
  IconAdjustments,
  IconList,
  IconBinaryTree2,
  IconTransform,
  IconChevronRight,
  IconRuler,
  IconAbc,
  IconBooks,
} from '@tabler/icons-react';
import { getProject } from '@/api/projects';
import TopBar from '@/components/TopBar';
import ErrorBoundary from '@/components/ErrorBoundary';
import { getApiErrorMessage, getApiErrorStatus } from '@/utils/errors';

interface NavItem {
  label: string;
  icon: React.ReactNode;
  path: string;
}

const configItems: NavItem[] = [
  { label: 'Attributes', icon: <IconAdjustments size={18} />, path: 'attributes' },
  { label: 'Variables', icon: <IconList size={18} />, path: 'variables' },
  { label: 'Builders', icon: <IconBinaryTree2 size={18} />, path: 'builders' },
  { label: 'Derivatives', icon: <IconTransform size={18} />, path: 'derivative-types' },
];

const rulesItems: NavItem[] = [
  { label: 'Word Rules', icon: <IconAbc size={18} />, path: 'rules/word' },
  { label: 'Derivative Rules', icon: <IconTransform size={18} />, path: 'rules/derivatives' },
  { label: 'Rules Library', icon: <IconBooks size={18} />, path: 'rules/library' },
];

export default function AppLayout() {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const [configOpen, setConfigOpen] = useState(true);
  const [rulesOpen, setRulesOpen] = useState(true);
  const [mobileOpened, { toggle: toggleMobile, close: closeMobile }] = useDisclosure();
  const [desktopOpened, { toggle: toggleDesktop }] = useDisclosure(true);

  const {
    data: project,
    isLoading: projectLoading,
    error: projectError,
    refetch: refetchProject,
    isFetching: projectFetching,
  } = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => getProject(projectId!),
    enabled: !!projectId,
  });

  // On phones the navbar covers the page, so choosing a page has to close it.
  useEffect(() => {
    closeMobile();
  }, [location.pathname, closeMobile]);

  const basePath = `/projects/${projectId}`;

  function isActive(path: string) {
    const fullPath = `${basePath}/${path}`;
    return location.pathname === fullPath || location.pathname.startsWith(`${fullPath}/`);
  }

  function isWordsActive() {
    return (
      location.pathname === basePath ||
      location.pathname === `${basePath}/` ||
      location.pathname.startsWith(`${basePath}/words`)
    );
  }

  function isConfigActive() {
    return configItems.some((item) => isActive(item.path));
  }

  function isRulesActive() {
    return rulesItems.some((item) => isActive(item.path));
  }

  function isSettingsActive() {
    return isActive('settings');
  }

  // Build breadcrumbs from the current path
  function getBreadcrumbs() {
    const crumbs: { label: string; href?: string }[] = [];
    crumbs.push({ label: project?.name ?? 'Project', href: basePath });

    const relativePath = location.pathname.replace(basePath, '').replace(/^\//, '');
    const segments = relativePath.split('/').filter(Boolean);

    if (segments.length === 0 || segments[0] === 'words') {
      crumbs.push({ label: 'Words' });
    } else if (segments[0] === 'settings') {
      crumbs.push({ label: 'Settings' });
    } else if (segments[0] === 'rules') {
      const sub = segments[1];
      const rulesItem = rulesItems.find((item) => item.path === `rules/${sub}`);
      crumbs.push({ label: 'Rules', href: `${basePath}/rules/library` });
      if (rulesItem) {
        crumbs.push({ label: rulesItem.label });
      }
    } else {
      const configItem = configItems.find((item) => item.path === segments[0]);
      if (configItem) {
        crumbs.push({ label: 'Configuration', href: `${basePath}/attributes` });
        crumbs.push({ label: configItem.label });
      }
    }

    return crumbs;
  }

  if (projectLoading) {
    return (
      <Center h="100vh">
        <Loader />
      </Center>
    );
  }

  if (!project) {
    const status = getApiErrorStatus(projectError);
    // A malformed id in the URL (400) is a project that doesn't exist.
    const isPermanent = status === 400 || status === 403 || status === 404;
    return (
      <Center h="100vh" p="lg">
        <Stack align="center" gap="sm" maw={420}>
          <Title order={3} ta="center">
            {status === 403
              ? 'You do not have access to this project'
              : isPermanent
                ? 'Project not found'
                : 'Could not load this project'}
          </Title>
          {!isPermanent && (
            <Text c="dimmed" size="sm" ta="center">
              {getApiErrorMessage(projectError, 'The server did not respond. Your project has not been affected.')}
            </Text>
          )}
          <Group>
            {!isPermanent && (
              <Button onClick={() => refetchProject()} loading={projectFetching}>
                Try again
              </Button>
            )}
            <Button variant="default" onClick={() => navigate('/')}>
              Back to projects
            </Button>
          </Group>
        </Stack>
      </Center>
    );
  }

  const breadcrumbs = getBreadcrumbs();

  return (
    <AppShell
      header={{ height: 56 }}
      navbar={{
        width: 260,
        breakpoint: 'sm',
        collapsed: { mobile: !mobileOpened, desktop: !desktopOpened },
      }}
      padding="lg"
      // Force the header and navbar to stay pinned regardless of parent
      // overflow. Without this Mantine's default `position: sticky` can
      // behave inconsistently on long pages, letting the nav scroll away.
      styles={{
        header: { position: 'fixed' },
        navbar: { position: 'fixed' },
      }}
    >
      {/* Header */}
      <AppShell.Header>
        <TopBar
          variant="appshell"
          leading={
            <>
              <Burger
                opened={mobileOpened}
                onClick={toggleMobile}
                hiddenFrom="sm"
                size="sm"
                aria-label={mobileOpened ? 'Close navigation' : 'Open navigation'}
                aria-expanded={mobileOpened}
              />
              <Burger
                opened={desktopOpened}
                onClick={toggleDesktop}
                visibleFrom="sm"
                size="sm"
                aria-label={desktopOpened ? 'Close navigation' : 'Open navigation'}
                aria-expanded={desktopOpened}
              />
            </>
          }
          breadcrumbs={
            <Breadcrumbs
              separatorMargin={6}
              style={{ flexWrap: 'nowrap', overflow: 'hidden' }}
            >
              {breadcrumbs.map((crumb, i) =>
                crumb.href && i < breadcrumbs.length - 1 ? (
                  <Anchor
                    key={i}
                    component={Link}
                    to={crumb.href}
                    size="sm"
                    style={{ whiteSpace: 'nowrap' }}
                  >
                    {crumb.label}
                  </Anchor>
                ) : (
                  <Text key={i} size="sm" fw={500} style={{ whiteSpace: 'nowrap' }}>
                    {crumb.label}
                  </Text>
                ),
              )}
            </Breadcrumbs>
          }
        />
      </AppShell.Header>

      {/* Sidebar */}
      <AppShell.Navbar p="sm">
        <AppShell.Section grow>
          <Box mb={4}>
            <Text size="xs" fw={600} c="dimmed" tt="uppercase" mb={8} px={8}>
              Navigation
            </Text>
          </Box>

          {/* Real links, so they take keyboard focus and can open in a new tab. The click
              also covers choosing the page already shown, where the path doesn't change. */}
          <NavLink
            component={Link}
            to={basePath}
            label="Words"
            leftSection={<IconSearch size={18} />}
            active={isWordsActive()}
            onClick={closeMobile}
            variant="light"
            mb={4}
          />

          <NavLink
            component="button"
            aria-expanded={configOpen}
            label="Configuration"
            leftSection={<IconAdjustments size={18} />}
            rightSection={
              <IconChevronRight
                size={14}
                style={{
                  transform: configOpen ? 'rotate(90deg)' : 'none',
                  transition: 'transform 150ms ease',
                }}
              />
            }
            active={isConfigActive()}
            onClick={() => setConfigOpen((o) => !o)}
            variant="light"
            mb={2}
          />
          <Collapse in={configOpen}>
            <Box pl="md">
              {configItems.map((item) => (
                <NavLink
                  key={item.path}
                  component={Link}
                  to={`${basePath}/${item.path}`}
                  label={item.label}
                  leftSection={item.icon}
                  active={isActive(item.path)}
                  onClick={closeMobile}
                  variant="light"
                  mb={2}
                />
              ))}
            </Box>
          </Collapse>

          <NavLink
            component="button"
            aria-expanded={rulesOpen}
            label="Rules"
            leftSection={<IconRuler size={18} />}
            rightSection={
              <IconChevronRight
                size={14}
                style={{
                  transform: rulesOpen ? 'rotate(90deg)' : 'none',
                  transition: 'transform 150ms ease',
                }}
              />
            }
            active={isRulesActive()}
            onClick={() => setRulesOpen((o) => !o)}
            variant="light"
            mb={2}
          />
          <Collapse in={rulesOpen}>
            <Box pl="md">
              {rulesItems.map((item) => (
                <NavLink
                  key={item.path}
                  component={Link}
                  to={`${basePath}/${item.path}`}
                  label={item.label}
                  leftSection={item.icon}
                  active={isActive(item.path)}
                  onClick={closeMobile}
                  variant="light"
                  mb={2}
                />
              ))}
            </Box>
          </Collapse>

          <Divider my="sm" />

          <NavLink
            component={Link}
            to={`${basePath}/settings`}
            label="Settings"
            leftSection={<IconSettings size={18} />}
            active={isSettingsActive()}
            onClick={closeMobile}
            variant="light"
          />
        </AppShell.Section>

        <AppShell.Section>
          <Divider mb="sm" />
          <Text size="xs" c="dimmed" ta="center" pb="xs">
            {project.name}
          </Text>
        </AppShell.Section>
      </AppShell.Navbar>

      {/* Content */}
      <AppShell.Main>
        {/* Inside the shell, so a page that fails or is still loading keeps the sidebar. */}
        <ErrorBoundary resetKey={location.pathname}>
          <Suspense fallback={<Center h="50vh"><Loader /></Center>}>
            <Outlet />
          </Suspense>
        </ErrorBoundary>
      </AppShell.Main>
    </AppShell>
  );
}
