import type { ReactNode } from 'react';
import { Box, Paper, Stack, Text, Title } from '@mantine/core';
import { IconLanguage } from '@tabler/icons-react';

interface AuthShellProps {
  title: string;
  subtitle?: string;
  maxWidth?: number;
  showVersion?: boolean;
  children: ReactNode;
}

/** The centred card that the sign-in and first-run pages share. */
export default function AuthShell({ title, subtitle, maxWidth = 420, showVersion, children }: AuthShellProps) {
  return (
    <Box
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'linear-gradient(135deg, var(--mantine-color-dark-7) 0%, var(--mantine-color-dark-6) 100%)',
      }}
    >
      <Paper shadow="xl" p={40} radius="lg" style={{ width: '100%', maxWidth }}>
        <Stack align="center" gap={4} mb="xl">
          <IconLanguage size={44} color="var(--mantine-color-atlantis-5)" stroke={1.5} />
          <Title order={2} ta="center" fw={700}>
            {title}
          </Title>
          {showVersion && (
            <Text c="dimmed" size="xs" ta="center">
              v{__APP_VERSION__}
            </Text>
          )}
          {subtitle && (
            <Text c="dimmed" size="sm" ta="center">
              {subtitle}
            </Text>
          )}
        </Stack>
        {children}
      </Paper>
    </Box>
  );
}
