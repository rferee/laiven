import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Alert, Button, Center, Group, Stack, Text, Title } from '@mantine/core';
import { IconAlertTriangle } from '@tabler/icons-react';
import { appUrl } from '@/utils/navigation';

const CHUNK_RELOAD_KEY = 'laiven:chunk-reload-at';
const CHUNK_RELOAD_COOLDOWN_MS = 30_000;

/** The wording browsers and bundlers use for a code file that failed to load. */
function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /dynamically imported module|importing a module script failed|unable to preload|loading (css )?chunk/i.test(message);
}

/**
 * After a deploy, an open tab asks for old file names that no longer exist, and a
 * reload fixes that. The timestamp stops a loop if the reload doesn't help.
 */
function reloadForNewVersion(): boolean {
  try {
    const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) ?? 0);
    if (Date.now() - last < CHUNK_RELOAD_COOLDOWN_MS) return false;
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}

interface ErrorBoundaryProps {
  children: ReactNode;
  /** The error is dropped when this changes, such as on navigation. */
  resetKey?: string;
}

interface ErrorBoundaryState {
  error: unknown;
  hasError: boolean;
  resetKey?: string;
}

export default class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, hasError: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return { error, hasError: true };
  }

  static getDerivedStateFromProps(props: ErrorBoundaryProps, state: ErrorBoundaryState): Partial<ErrorBoundaryState> | null {
    if (props.resetKey === state.resetKey) return null;
    return { error: null, hasError: false, resetKey: props.resetKey };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    if (isChunkLoadError(error) && reloadForNewVersion()) return;
    console.error('Page failed to render', error, info.componentStack);
  }

  render() {
    if (!this.state.hasError) return this.props.children;

    const outdated = isChunkLoadError(this.state.error);
    return (
      <Center mih="60vh" p="lg">
        <Stack gap="md" maw={480}>
          <Title order={3}>{outdated ? 'This page could not be loaded' : 'Something went wrong on this page'}</Title>
          <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />}>
            <Text size="sm">
              {outdated
                ? 'Laiven may have been updated, or the connection dropped. Reloading usually fixes this.'
                : 'Reloading usually fixes this. Changes you had not saved on this page may be lost.'}
            </Text>
          </Alert>
          <Group>
            <Button onClick={() => window.location.reload()}>Reload</Button>
            <Button variant="default" onClick={() => window.location.assign(appUrl('/'))}>
              Go to dashboard
            </Button>
          </Group>
        </Stack>
      </Center>
    );
  }
}
