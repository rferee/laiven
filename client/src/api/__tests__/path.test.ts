import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/api/client', () => ({
  default: {
    get: vi.fn().mockResolvedValue({ data: {} }),
    post: vi.fn().mockResolvedValue({ data: {} }),
    delete: vi.fn().mockResolvedValue({ data: {} }),
  },
}));

import apiClient from '@/api/client';
import { seg } from '@/api/path';
import { deleteWord, getWordVersion, restoreWordVersion } from '@/api/words';
import { removeMember } from '@/api/projects';

beforeEach(() => {
  vi.mocked(apiClient.get).mockClear();
  vi.mocked(apiClient.post).mockClear();
  vi.mocked(apiClient.delete).mockClear();
});

describe('API paths: route params stay inside their segment', () => {
  it('encodes a slash, so a crafted word id cannot reach another endpoint', async () => {
    await deleteWord('P', '../../../users/U');

    expect(apiClient.delete).toHaveBeenCalledWith('/projects/P/words/..%2F..%2F..%2Fusers%2FU');
  });

  it('encodes ? and #, which would end the path', async () => {
    await getWordVersion('P', 'W', 'v1?x=1#y');

    expect(apiClient.get).toHaveBeenCalledWith('/projects/P/words/W/versions/v1%3Fx%3D1%23y');
  });

  it('encodes every segment, the project id included', async () => {
    await removeMember('a/b', 'c/d');

    expect(apiClient.delete).toHaveBeenCalledWith('/projects/a%2Fb/members/c%2Fd');
  });

  it('refuses a dot segment, which the browser would resolve even encoded', async () => {
    await expect(restoreWordVersion('P', 'W', '..')).rejects.toThrow('Not a valid path segment');
    await expect(deleteWord('P', '.')).rejects.toThrow('Not a valid path segment');

    expect(apiClient.post).not.toHaveBeenCalled();
    expect(apiClient.delete).not.toHaveBeenCalled();
  });

  it('leaves ordinary ids as they are', () => {
    expect(seg('0b6c6a8e-3c1d-4a7e-9f3b-2d1e5c4b7a90')).toBe('0b6c6a8e-3c1d-4a7e-9f3b-2d1e5c4b7a90');
    expect(seg('...')).toBe('...');
  });
});
