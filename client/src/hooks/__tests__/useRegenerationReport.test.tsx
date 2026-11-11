import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { Notifications, notifications } from '@mantine/notifications';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as wordsApi from '@/api/words';
import type { RegenerationStatus } from '@/api/words';
import RegenerationWatcher from '@/components/RegenerationWatcher';
import { forgetRegenerationWatches, useRegenerationReport } from '@/hooks/useRegenerationReport';

vi.mock('@/api/words', async (original) => ({
  ...(await original<typeof wordsApi>()),
  getRegenerationStatus: vi.fn(),
}));

const status = (overrides: Partial<RegenerationStatus>): RegenerationStatus => ({
  status: 'completed',
  requestedGeneration: 2,
  completedGeneration: 1,
  wordsProcessed: 0,
  wordsChanged: 0,
  issueCount: 0,
  lastIssue: null,
  lastError: null,
  ...overrides,
});

afterEach(() => {
  forgetRegenerationWatches();
  act(() => notifications.clean());
  vi.mocked(wordsApi.getRegenerationStatus).mockReset();
});

let report: ReturnType<typeof useRegenerationReport>['report'];

function ConfigPage() {
  const result = useRegenerationReport('p1');
  report = result.report;
  return <div>Config page: {result.regenerating ? 'regenerating' : 'idle'}</div>;
}

function renderApp(queryClient: QueryClient, showPage: boolean) {
  return (
    <QueryClientProvider client={queryClient}>
      <MantineProvider>
        <Notifications />
        <RegenerationWatcher />
        {showPage && <ConfigPage />}
      </MantineProvider>
    </QueryClientProvider>
  );
}

describe('regeneration report', () => {
  it('keeps following a run after its page is left, then reports it and refreshes the words', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wordsKey = ['words-list', 'p1', 'word', 'asc', 1, 50];
    queryClient.setQueryData(wordsKey, { items: [], total: 0 });
    vi.mocked(wordsApi.getRegenerationStatus).mockResolvedValue(status({ status: 'running' }));

    const { rerender } = render(renderApp(queryClient, true));
    act(() => report(status({ status: 'running' })));
    expect(await screen.findByText('Updating derivatives')).toBeTruthy();
    await waitFor(() => expect(wordsApi.getRegenerationStatus).toHaveBeenCalledWith('p1'));

    rerender(renderApp(queryClient, false));
    expect(screen.queryByText(/Config page/)).toBeNull();
    vi.mocked(wordsApi.getRegenerationStatus).mockResolvedValue(
      status({ status: 'failed', lastError: 'The builder ran out of time.' }),
    );

    expect(await screen.findByText('Derivatives were not fully updated', {}, { timeout: 8000 })).toBeTruthy();
    expect(screen.getByText('The builder ran out of time.')).toBeTruthy();
    expect(queryClient.getQueryState(wordsKey)?.isInvalidated).toBe(true);
  }, 20000);

  it('stops following a project that is no longer there', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.mocked(wordsApi.getRegenerationStatus).mockRejectedValue({ isAxiosError: true, response: { status: 404, data: {} } });

    render(renderApp(queryClient, true));
    act(() => report(status({ status: 'running' })));
    expect(screen.getByText('Config page: regenerating')).toBeTruthy();

    expect(await screen.findByText('Config page: idle')).toBeTruthy();
    expect(wordsApi.getRegenerationStatus).toHaveBeenCalledTimes(1);
  });
});
