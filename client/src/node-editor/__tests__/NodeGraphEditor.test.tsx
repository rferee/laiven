import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NodeGraphEditor } from '../NodeGraphEditor';
import type { NodeGraph } from '../types';

vi.mock('@/api/client', () => ({
  default: {
    get: vi.fn().mockResolvedValue({
      data: {
        items: [
          {
            type: 'append',
            label: 'Append',
            category: 'Transform',
            description: 'Appends a suffix to the input string.',
            inputs: [{ id: 'input', label: 'Input', type: 'string' }],
            outputs: [{ id: 'output', label: 'Result', type: 'string' }],
          },
        ],
      },
    }),
  },
}));

describe('NodeGraphEditor', () => {
  it('draws stored nodes that have no usable position at the origin', async () => {
    // The server accepts graphs from API clients without checking positions.
    const initialGraph = {
      nodes: [
        { id: 'missing', type: 'append', data: {} },
        { id: 'not-numbers', type: 'append', position: { x: '15', y: null }, data: {} },
      ],
      edges: [],
    } as unknown as NodeGraph;
    const onStateChange = vi.fn();

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MantineProvider>
          <NodeGraphEditor
            mode="builder"
            initialGraph={initialGraph}
            readOnly
            testOpen={false}
            onSave={() => {}}
            onTest={() => Promise.reject(new Error('not run'))}
            onStateChange={onStateChange}
          />
        </MantineProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getAllByText('Append')).toHaveLength(2));
    const { graph, dirty } = onStateChange.mock.lastCall![0];
    expect(graph.nodes.map((node: { position: unknown }) => node.position)).toEqual([{ x: 0, y: 0 }, { x: 0, y: 0 }]);
    expect(dirty).toBe(false);
  });
});
