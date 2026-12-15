// Tests §12.5.1 split step 12 — gemini/operations.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockGenerateContent = vi.hoisted(() => vi.fn());
const mockGetApiKey = vi.hoisted(() => vi.fn<() => string | null>(() => null));

vi.mock('../ai/geminiClientFactory.js', () => ({
  createGeminiClient: () => ({
    models: {
      generateContent: (...args: unknown[]) => mockGenerateContent(...args),
    },
  }),
}));

vi.mock('../ai/geminiApiKey.js', () => ({
  getGeminiApiKey: () => mockGetApiKey(),
}));

vi.mock('../ragService', () => ({
  searchRelevantContext: vi.fn(async () => 'mock-ctx'),
}));

import {
  generateISOAuditChecklist,
  processDocumentToNodes,
  processDocumentToNodesDetailed,
  auditAISuggestion,
  analyzeDocumentCompliance,
  investigateIncidentWithAI,
  auditProjectComplianceWithAI,
  analyzeAttendancePatterns,
} from './operations';

beforeEach(() => {
  mockGetApiKey.mockReturnValue(null);
  mockGenerateContent.mockReset();
});

describe('operations — sin API_KEY', () => {
  it('generateISOAuditChecklist throws', async () => {
    await expect(generateISOAuditChecklist('topic', 'ctx')).rejects.toThrow(
      'GEMINI_API_KEY is not configured',
    );
  });

  it('processDocumentToNodes throws', async () => {
    await expect(processDocumentToNodes('doc text')).rejects.toThrow(
      'GEMINI_API_KEY is not configured',
    );
  });

  it('auditAISuggestion throws', async () => {
    await expect(auditAISuggestion('s', 'c')).rejects.toThrow(
      'GEMINI_API_KEY is not configured',
    );
  });

  it('analyzeDocumentCompliance throws sin API_KEY cuando hay texto analizable', async () => {
    await expect(
      analyzeDocumentCompliance('texto real del documento '.repeat(4), 'norm'),
    ).rejects.toThrow('GEMINI_API_KEY is not configured');
  });

  it('analyzeDocumentCompliance NO declara cumplimiento sin texto analizable', async () => {
    // Sin API_KEY y con texto insuficiente: el guard de análisis gana y
    // devuelve el resultado explícito en vez de lanzar (tarea P1).
    const result = await analyzeDocumentCompliance('', 'norm');
    expect(result.isCompliant).toBe(false);
    expect(result.complianceScore).toBe(0);
  });

  it('investigateIncidentWithAI throws', async () => {
    await expect(
      investigateIncidentWithAI('title', 'desc', 'ctx'),
    ).rejects.toThrow('GEMINI_API_KEY is not configured');
  });

  it('auditProjectComplianceWithAI throws', async () => {
    await expect(
      auditProjectComplianceWithAI('proyecto', 'pCtx', 'normCtx'),
    ).rejects.toThrow('GEMINI_API_KEY is not configured');
  });

  it('analyzeAttendancePatterns throws', async () => {
    await expect(
      analyzeAttendancePatterns('proyecto', 'data'),
    ).rejects.toThrow('GEMINI_API_KEY is not configured');
  });
});

describe('operations — contract', () => {
  it('7 funciones son async', () => {
    for (const fn of [
      generateISOAuditChecklist,
      processDocumentToNodes,
      auditAISuggestion,
      analyzeDocumentCompliance,
      investigateIncidentWithAI,
      auditProjectComplianceWithAI,
      analyzeAttendancePatterns,
    ]) {
      expect(fn.constructor.name).toBe('AsyncFunction');
    }
  });
});

describe('processDocumentToNodesDetailed (P190-02)', () => {
  const twoChunkText = 'A'.repeat(8000) + 'B'.repeat(500);

  it('ALL_CHUNKS_FAILED: devuelve status=failed con failedChunks y processDocumentToNodes rechaza', async () => {
    mockGetApiKey.mockReturnValue('test-key');
    mockGenerateContent.mockRejectedValue(new Error('Gemini rate limit'));

    const res = await processDocumentToNodesDetailed(twoChunkText);
    expect(res.status).toBe('failed');
    expect(res.totalChunks).toBe(2);
    expect(res.succeededChunks).toBe(0);
    expect(res.failedChunks).toHaveLength(2);
    expect(res.nodes).toEqual([]);

    await expect(processDocumentToNodes(twoChunkText)).rejects.toThrow('Gemini rate limit');
  });

  it('PARTIAL_CHUNK_FAILURE: devuelve status=partial con nodos válidos y metadata del chunk fallido', async () => {
    mockGetApiKey.mockReturnValue('test-key');
    mockGenerateContent
      .mockResolvedValueOnce({
        text: JSON.stringify([
          { title: 'Norma 1', content: 'Contenido válido del chunk 0.', tags: ['norma'] },
        ]),
      })
      .mockRejectedValueOnce(new Error('Timeout chunk 1'));

    const res = await processDocumentToNodesDetailed(twoChunkText);
    expect(res.status).toBe('partial');
    expect(res.totalChunks).toBe(2);
    expect(res.succeededChunks).toBe(1);
    expect(res.nodes).toHaveLength(1);
    expect(res.failedChunks).toHaveLength(1);
    expect(res.failedChunks[0].chunkIndex).toBe(1);
    expect(res.failedChunks[0].error).toContain('Timeout chunk 1');
  });
});
