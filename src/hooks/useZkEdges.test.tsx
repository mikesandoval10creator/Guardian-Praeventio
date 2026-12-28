// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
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
    expect(result.current.nextCursor).toBeNull();
  });

  it('exposes nextCursor and appends deduplicated edges on loadMore', async () => {
    H.fetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          edges: [{ id: 'e3' }, { id: 'e2' }],
          truncated: true,
          limit: 2,
          nextCursor: '2026-08-20T00:00:02.000Z',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          edges: [{ id: 'e2' }, { id: 'e1' }],
          truncated: false,
          limit: 2,
          nextCursor: null,
        }),
      });

    const { result } = renderHook(() => useZkEdges('p1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.edges.map((e) => e.id)).toEqual(['e3', 'e2']);
    expect(result.current.nextCursor).toBe('2026-08-20T00:00:02.000Z');
    expect(result.current.truncated).toBe(true);

    await act(async () => {
      await result.current.loadMore();
    });

    expect(H.fetch).toHaveBeenCalledTimes(2);
    const secondCallBody = JSON.parse(
      (H.fetch.mock.calls[1][1] as { body: string }).body,
    );
    expect(secondCallBody).toEqual({
      projectId: 'p1',
      limit: ZK_EDGES_LIMIT,
      cursor: '2026-08-20T00:00:02.000Z',
    });
    expect(result.current.edges.map((e) => e.id)).toEqual(['e3', 'e2', 'e1']);
    expect(result.current.truncated).toBe(false);
    expect(result.current.nextCursor).toBeNull();
  });

  it('keeps existing edges when loadMore fails', async () => {
    H.fetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          edges: [{ id: 'e3' }],
          truncated: true,
          limit: 1,
          nextCursor: '2026-08-20T00:00:03.000Z',
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => ({ error: 'page2_boom' }),
      });

    const { result } = renderHook(() => useZkEdges('p1'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.loadMore();
    });

    expect(result.current.edges.map((e) => e.id)).toEqual(['e3']);
    expect(result.current.nextCursor).toBe('2026-08-20T00:00:03.000Z');
    expect(result.current.truncated).toBe(true);
    expect(result.current.error).toContain('page2_boom');
  });

  it('clears nextCursor and ignores stale loadMore after switching project', async () => {
    let resolvePage2!: (value: unknown) => void;
    H.fetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          edges: [{ id: 'p1-e1' }],
          truncated: true,
          limit: 1,
          nextCursor: '2026-08-20T00:00:01.000Z',
        }),
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePage2 = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          edges: [{ id: 'p2-e1' }],
          truncated: false,
          limit: 1,
          nextCursor: null,
        }),
      });

    const { result, rerender } = renderHook(
      ({ pid }: { pid: string | null }) => useZkEdges(pid),
      { initialProps: { pid: 'p1' } },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    let loadMorePromise!: Promise<void>;
    act(() => {
      loadMorePromise = result.current.loadMore();
    });

    rerender({ pid: 'p2' });
    await waitFor(() =>
      expect(result.current.edges.map((e) => e.id)).toEqual(['p2-e1']),
    );

    resolvePage2({
      ok: true,
      json: async () => ({
        edges: [{ id: 'p1-e2' }],
        truncated: false,
        limit: 1,
        nextCursor: null,
      }),
    });
    await act(async () => {
      await loadMorePromise;
    });

    expect(result.current.edges.map((e) => e.id)).toEqual(['p2-e1']);
    expect(result.current.nextCursor).toBeNull();
  });
});
