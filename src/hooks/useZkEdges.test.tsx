// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useZkEdges, ZK_EDGES_LIMIT } from './useZkEdges';

const H = vi.hoisted(() => ({
  apiAuthHeaderOrThrow: vi.fn(async () => 'Bearer tok'),
  fetch: vi.fn(),
}));

vi.mock('../lib/apiAuth', () => ({
  apiAuthHeaderOrThrow: H.apiAuthHeaderOrThrow,
}));
vi.mock('../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

beforeEach(() => {
  H.apiAuthHeaderOrThrow.mockReset().mockResolvedValue('Bearer tok');
  H.fetch.mockReset();
  vi.stubGlobal('fetch', H.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useZkEdges (F5-1 honest truncation)', () => {
  it('exposes truncated=true and limit when /get-edges returns a truncated response', async () => {
    H.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        edges: [{ id: 'e1' }],
        truncated: true,
        limit: ZK_EDGES_LIMIT,
      }),
    });

    const { result } = renderHook(() => useZkEdges('p1'));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.edges).toHaveLength(1);
    expect(result.current.truncated).toBe(true);
    expect(result.current.limit).toBe(ZK_EDGES_LIMIT);
    expect(result.current.error).toBeUndefined();
  });

  it('defaults truncated=false when backend returns truncated=false or projectId is absent', async () => {
    const empty = renderHook(() => useZkEdges(null));
    expect(empty.result.current.edges).toEqual([]);
    expect(empty.result.current.truncated).toBe(false);
    expect(empty.result.current.limit).toBeNull();
    expect(H.fetch).not.toHaveBeenCalled();

    H.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ edges: [], truncated: false, limit: 500 }),
    });
    const full = renderHook(() => useZkEdges('p2'));
    await waitFor(() => expect(full.result.current.loading).toBe(false));
    expect(full.result.current.truncated).toBe(false);
    expect(full.result.current.limit).toBe(500);
  });

  it('clears truncated and limit on fetch error', async () => {
    H.fetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      json: async () => ({ error: 'boom' }),
    });

    const { result } = renderHook(() => useZkEdges('p1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toContain('boom');
    expect(result.current.edges).toEqual([]);
    expect(result.current.truncated).toBe(false);
    expect(result.current.limit).toBeNull();
  });
});
