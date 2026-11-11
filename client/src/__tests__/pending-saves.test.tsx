import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { MantineProvider } from '@mantine/core';
import { ModalsProvider } from '@mantine/modals';
import { Notifications } from '@mantine/notifications';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import apiClient from '@/api/client';

// A save that lands closes or resets its editor, so nothing may be typed while it runs.

vi.mock('@/api/client', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    interceptors: { response: { use: vi.fn() } },
  },
}));

const project = { id: 'p1', name: 'Test Project', role: 'project_admin' };

const word = {
  id: 'w1',
  projectId: 'p1',
  attributeValues: { a1: 'velar' },
  derivatives: [{ derivativeTypeId: 'dt1', name: 'Plural', value: 'velari', isUserModified: false }],
  revision: 1,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  createdBy: 'u1',
};

const variable = {
  id: 'v1',
  projectId: 'p1',
  name: 'Vowels',
  kind: 'array',
  dataType: 'string',
  items: [{ id: 'i1', variableId: 'v1', value: 'a', displayOrder: 0 }],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const never = () => new Promise<never>(() => {});

beforeEach(() => {
  vi.mocked(apiClient.get).mockImplementation(async (url: string) => {
    if (/^\/projects\/[^/]+$/.test(url)) return { data: project };
    if (/\/attributes$/.test(url)) {
      return {
        data: { items: [{ id: 'a1', name: 'Word', identifier: 'word', type: 'string', required: true, sortOrder: 0 }] },
      };
    }
    if (/\/words\/w1$/.test(url)) return { data: word };
    if (/\/words\/w1\/versions$/.test(url)) return { data: { items: [], nextCursor: null } };
    if (/\/variables$/.test(url)) return { data: { items: [variable] } };
    return { data: { items: [] } };
  });
  for (const method of ['post', 'put', 'patch', 'delete'] as const) {
    vi.mocked(apiClient[method]).mockReset();
    vi.mocked(apiClient[method]).mockImplementation(never);
  }
});

async function renderAt(path: string, routePath: string, page: () => Promise<{ default: React.ComponentType }>) {
  const Page = (await page()).default;
  const router = createMemoryRouter([{ path: routePath, element: <Page /> }], { initialEntries: [path] });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MantineProvider>
        <ModalsProvider>
          <Notifications />
          <RouterProvider router={router} />
        </ModalsProvider>
      </MantineProvider>
    </QueryClientProvider>,
  );
}

describe('WordEditorPage derivatives', () => {
  it('locks the derivative input while its value is being saved', async () => {
    const user = userEvent.setup();
    await renderAt('/projects/p1/words/w1', '/projects/:projectId/words/:wordId', () => import('@/pages/WordEditorPage'));

    await user.click(await screen.findByText('velari'));
    const input = screen.getByPlaceholderText('Enter derivative value...');
    await user.clear(input);
    await user.type(input, 'velaren');
    // The word has a Save of its own.
    const editor = input.closest<HTMLElement>('.mantine-Group-root')!;
    await user.click(within(editor).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(apiClient.patch).toHaveBeenCalled());
    expect(input).toBeDisabled();
    expect(input).toHaveValue('velaren');
  });

  it('names the rules that refused a derivative value', async () => {
    vi.mocked(apiClient.patch).mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 400,
        data: {
          error: 'Validation failed',
          code: 'VALIDATION_ERROR',
          errors: [{ ruleName: 'Ends in a vowel', message: 'Must end in a vowel', required: true, touchedAttributes: [] }],
          warnings: [],
        },
      },
    });
    const user = userEvent.setup();
    await renderAt('/projects/p1/words/w1', '/projects/:projectId/words/:wordId', () => import('@/pages/WordEditorPage'));

    await user.click(await screen.findByText('velari'));
    const input = screen.getByPlaceholderText('Enter derivative value...');
    await user.clear(input);
    await user.type(input, 'velarn');
    const editor = input.closest<HTMLElement>('.mantine-Group-root')!;
    await user.click(within(editor).getByRole('button', { name: 'Save' }));

    expect(await screen.findByText(/Ends in a vowel: Must end in a vowel/)).toBeInTheDocument();
  });
});

describe('VariablesPage form', () => {
  it('locks an open variable while its changes are being saved', async () => {
    const user = userEvent.setup();
    await renderAt('/projects/p1/variables', '/projects/:projectId/variables', () => import('@/pages/VariablesPage'));

    await user.click(await screen.findByText('Vowels'));
    const name = await screen.findByLabelText(/Name/);
    await user.type(name, ' and more');
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(apiClient.put).toHaveBeenCalled());
    expect(name).toBeDisabled();
    expect(name).toHaveValue('Vowels and more');
  });

  it('locks a new variable while it is being created', async () => {
    const user = userEvent.setup();
    await renderAt('/projects/p1/variables', '/projects/:projectId/variables', () => import('@/pages/VariablesPage'));

    await user.click(await screen.findByRole('button', { name: 'Add Variable' }));
    const name = await screen.findByLabelText(/Name/);
    await user.type(name, 'Consonants');
    await user.click(screen.getByRole('button', { name: 'Create Variable' }));

    await waitFor(() => expect(apiClient.post).toHaveBeenCalled());
    expect(name).toBeDisabled();
  });
});
