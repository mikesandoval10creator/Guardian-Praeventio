// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeAuditTrailZkNodes } from './AuditTrail';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.AUDIT,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeAuditTrailZkNodes', () => {
  it('groups all 10 LLM audit-trail and RAG context nodes scoped to projectId', () => {
    const nodes: RiskNode[] = [
      makeNode('a1', 'p1', { canonicalKind: 'audit-trail-prompt' }),
      makeNode('a2', 'p1', { canonicalKind: 'audit-trail-response' }),
      makeNode('a3', 'p1', { sourceType: 'audit-trail-tool-call' }),
      makeNode('a4', 'p1', { canonicalKind: 'audit-trail-decision' }),
      makeNode('a5', 'p1', { canonicalKind: 'safety-learning', flowStage: 'audit-trail-override-by-human' }),
      makeNode('r1', 'p1', { canonicalKind: 'rag-citation' }),
      makeNode('r2', 'p1', { canonicalKind: 'rag-chunk-retrieved' }),
      makeNode('r3', 'p1', { canonicalKind: 'rag-context-augmented' }),
      makeNode('r4', 'p1', { canonicalKind: 'env-context-snapshot' }),
      makeNode('r5', 'p1', { canonicalKind: 'gran-maestro-output-json' }),
      makeNode('other', 'p1', { canonicalKind: 'fire-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'audit-trail-prompt' }),
    ];

    expect(summarizeAuditTrailZkNodes(nodes, 'p1')).toEqual({
      total: 10,
      llmAuditTrail: 5,
      ragContext: 5,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeAuditTrailZkNodes([], 'p1')).toEqual({
      total: 0,
      llmAuditTrail: 0,
      ragContext: 0,
    });
    expect(summarizeAuditTrailZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
