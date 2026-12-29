import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchCoachZkContext, type FetchCoachZkContextResponse } from './useCoachRag';

const mocks = vi.hoisted(() => ({
  apiAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
}));

vi.mock('../lib/apiAuth', () => ({
  apiAuthHeaders: mocks.apiAuthHeaders,
}));

const sampleResponse: FetchCoachZkContextResponse = {
  answer: 'Revisa el riesgo de altura [node-1].',
  provider: 'gemini',
  fallbackUsed: false,
  isEmpty: false,
  keywords: ['altura'],
  groundingNodeIds: ['node-1'],
  relevantNodes: [
    {
      id: 'node-1',
      type: 'Riesgo',
      title: 'Trabajo en altura sin línea de vida',
      description: 'Hallazgo crítico abierto en sector norte.',
    },
  ],
  promptContext: 'context',
  systemInstructions: 'instructions',
  validation: { ok: true, citedIds: ['node-1'] },
};

describe('fetchCoachZkContext', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    mocks.apiAuthHeaders.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('envía POST a /api/sprint-k/:projectId/coach-rag/zk-context con auth y payload serializado', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => sampleResponse,
    });

    const input = { question: 'riesgos críticos', generateAnswer: true };
    const result = await fetchCoachZkContext('proj/1', input);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sprint-k/proj%2F1/coach-rag/zk-context',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify(input),
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        }),
      }),
    );
    expect(result).toEqual(sampleResponse);
  });

  it('propaga el error del servidor cuando HTTP status no es OK', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: 'tenant_not_found' }),
    });

    await expect(
      fetchCoachZkContext('proj-1', { question: 'hola' }),
    ).rejects.toThrow('tenant_not_found');
  });
});
