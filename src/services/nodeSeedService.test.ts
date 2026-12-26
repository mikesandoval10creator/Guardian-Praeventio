import { beforeEach, describe, expect, it, vi } from 'vitest';
import { risks } from '../data/risks';

const H = vi.hoisted(() => {
  let seq = 0;
  return {
    resetSeq: () => {
      seq = 0;
    },
    createGraphNode: vi.fn(async (_node: Record<string, unknown>, _projectId: string) => {
      seq += 1;
      return `queued-node-${seq}`;
    }),
    connectGraphNodes: vi.fn(
      async (_fromId: string, _toId: string, _projectId: string, _type?: string) => undefined,
    ),
    addDoc: vi.fn(async () => ({ id: 'legacy-node' })),
  };
});

vi.mock('./zettelkasten/graphMutations', () => ({
  createGraphNode: H.createGraphNode,
  connectGraphNodes: H.connectGraphNodes,
}));
vi.mock('firebase/firestore', () => ({
  collection: vi.fn(() => ({})),
  addDoc: H.addDoc,
  serverTimestamp: vi.fn(),
}));
vi.mock('./firebase', () => ({ db: {} }));

import { SEED_COUNT, seedProjectNodes } from './nodeSeedService';

beforeEach(() => {
  H.resetSeq();
  let seq = 0;
  H.createGraphNode.mockReset().mockImplementation(async () => {
    seq += 1;
    return `queued-node-${seq}`;
  });
  H.connectGraphNodes.mockReset().mockResolvedValue(undefined);
  H.addDoc.mockReset().mockResolvedValue({ id: 'legacy-node' });
});

describe('seedProjectNodes', () => {
  it('preserves generic risks and Blocks I-VIII by queuing every seed through the tenant-scoped server writer', async () => {
    const seeded = await seedProjectNodes('project-1', 'user-1');

    expect(seeded).toBe(SEED_COUNT);
    expect(SEED_COUNT).toBeGreaterThan(risks.length);
    expect(H.createGraphNode).toHaveBeenCalledTimes(SEED_COUNT);
    expect(H.addDoc).not.toHaveBeenCalled();
    for (const [node, projectId] of H.createGraphNode.mock.calls) {
      expect(projectId).toBe('project-1');
      expect(node.projectId).toBe('project-1');
      expect((node.metadata as Record<string, unknown>).createdBy).toBe('user-1');
      expect(node.createdAt).toEqual(expect.any(String));
      expect(node.updatedAt).toEqual(expect.any(String));
    }
  });

  it('connects seeded NORMATIVE -> RISK (regulates) and RISK -> EPP (requires) nodes via connectGraphNodes (PR F2-5)', async () => {
    await seedProjectNodes('project-1', 'user-1');

    // 2 NORMATIVE (Ley 16.744, DS 594/1999) + 1 EPP (EPP Básico Obra)
    // conectados a todos los RISK sembrados (risks.length + 3 riesgos base).
    const totalRisks = risks.length + 3;
    const expectedRegulates = 2 * totalRisks;
    const expectedRequires = totalRisks * 1;

    expect(H.connectGraphNodes).toHaveBeenCalledTimes(expectedRegulates + expectedRequires);

    const regulatesCalls = H.connectGraphNodes.mock.calls.filter(([, , , type]) => type === 'regulates');
    const requiresCalls = H.connectGraphNodes.mock.calls.filter(([, , , type]) => type === 'requires');
    expect(regulatesCalls).toHaveLength(expectedRegulates);
    expect(requiresCalls).toHaveLength(expectedRequires);

    for (const [fromId, toId, projectId] of H.connectGraphNodes.mock.calls) {
      expect(projectId).toBe('project-1');
      expect(fromId).not.toBe(toId);
    }
  });
});
