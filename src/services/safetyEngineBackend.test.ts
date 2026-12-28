// SPDX-License-Identifier: MIT
//
// Tests for safetyEngineBackend.performProjectSafetyHealthCheck (PR F5-6).

import { beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({
  trace: [] as Array<{ source: string; op: string; args: unknown[] }>,
  docsBySource: {
    nodes: [] as Array<{ id: string; data: Record<string, unknown> }>,
    zettelkasten_nodes: [] as Array<{ id: string; data: Record<string, unknown> }>,
    cg_zettelkasten_nodes: [] as Array<{ id: string; data: Record<string, unknown> }>,
  },
  projectExists: true,
  projectName: 'Proyecto Demo',
  healthCheckSet: vi.fn(async () => undefined),
  processGlobalSafetyAudit: vi.fn(async () => ({ score: 85, summary: 'ok' })),
  calculateComplianceSummary: vi.fn(async () => ({ status: 'ok', count: 0 })),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
}));

function makeQueryMock(source: keyof typeof H.docsBySource) {
  let cap = Infinity;
  const q = {
    where(...args: unknown[]) {
      H.trace.push({ source, op: 'where', args });
      return q;
    },
    orderBy(...args: unknown[]) {
      H.trace.push({ source, op: 'orderBy', args });
      return q;
    },
    limit(n: number) {
      H.trace.push({ source, op: 'limit', args: [n] });
      cap = n;
      return q;
    },
    async get() {
      const slice = H.docsBySource[source].slice(0, cap);
      return {
        docs: slice.map((d) => ({ id: d.id, data: () => d.data })),
      };
    },
  };
  return q;
}

const fakeDb = {
  collection(name: string) {
    if (name === 'projects') {
      return {
        doc(_projectId: string) {
          return {
            get: async () => ({
              exists: H.projectExists,
              data: () => ({ name: H.projectName }),
            }),
            collection(sub: string) {
              if (sub === 'health_checks') {
                return {
                  doc: () => ({ set: H.healthCheckSet }),
                };
              }
              return {
                limit: () => ({ get: async () => ({ docs: [] }) }),
                get: async () => ({ docs: [] }),
              };
            },
          };
        },
      };
    }
    if (name === 'telemetry_events') {
      return {
        where: () => ({ limit: () => ({ get: async () => ({ docs: [] }) }) }),
      };
    }
    if (name === 'nodes') return makeQueryMock('nodes');
    if (name === 'zettelkasten_nodes') return makeQueryMock('zettelkasten_nodes');
    throw new Error(`unexpected collection: ${name}`);
  },
  collectionGroup(name: string) {
    if (name === 'zettelkasten_nodes') return makeQueryMock('cg_zettelkasten_nodes');
    throw new Error(`unexpected collectionGroup: ${name}`);
  },
};

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => fakeDb,
  FieldValue: { serverTimestamp: () => '__SERVER_TS__' },
}));
vi.mock('./geminiBackend.js', () => ({
  processGlobalSafetyAudit: H.processGlobalSafetyAudit,
  calculateComplianceSummary: H.calculateComplianceSummary,
}));
vi.mock('../utils/logger', () => ({
  logger: {
    warn: H.loggerWarn,
    error: H.loggerError,
    info: vi.fn(),
  },
}));

import {
  performProjectSafetyHealthCheck,
  SAFETY_ENGINE_NODES_LIMIT,
} from './safetyEngineBackend.js';

beforeEach(() => {
  vi.clearAllMocks();
  H.trace.length = 0;
  H.projectExists = true;
  H.docsBySource.nodes = [];
  H.docsBySource.zettelkasten_nodes = [];
  H.docsBySource.cg_zettelkasten_nodes = [];
});

describe('performProjectSafetyHealthCheck (PR F5-6)', () => {
  it('returns null when project does not exist', async () => {
    H.projectExists = false;
    await expect(performProjectSafetyHealthCheck('missing')).resolves.toBeNull();
    expect(H.processGlobalSafetyAudit).not.toHaveBeenCalled();
  });

  it('bounds all 3 node queries with limit+1 probe and orders canonical nodes by updatedAt desc', async () => {
    await performProjectSafetyHealthCheck('p1');

    const probe = SAFETY_ENGINE_NODES_LIMIT + 1;
    expect(H.trace).toContainEqual({ source: 'nodes', op: 'where', args: ['projectId', '==', 'p1'] });
    expect(H.trace).toContainEqual({ source: 'nodes', op: 'orderBy', args: ['updatedAt', 'desc'] });
    expect(H.trace).toContainEqual({ source: 'nodes', op: 'limit', args: [probe] });

    expect(H.trace).toContainEqual({ source: 'zettelkasten_nodes', op: 'where', args: ['projectId', '==', 'p1'] });
    expect(H.trace).toContainEqual({ source: 'zettelkasten_nodes', op: 'limit', args: [probe] });
    expect(H.trace.some((t) => t.source === 'zettelkasten_nodes' && t.op === 'orderBy')).toBe(false);

    expect(H.trace).toContainEqual({ source: 'cg_zettelkasten_nodes', op: 'where', args: ['projectId', '==', 'p1'] });
    expect(H.trace).toContainEqual({ source: 'cg_zettelkasten_nodes', op: 'limit', args: [probe] });
    expect(H.trace.some((t) => t.source === 'cg_zettelkasten_nodes' && t.op === 'orderBy')).toBe(false);
  });

  it('merges all 3 sources, preserves legacy-only docs, and lets canonical nodes win on logical id collision', async () => {
    H.docsBySource.cg_zettelkasten_nodes = [
      { id: 'shared-1', data: { title: 'Scoped Old', projectId: 'p1' } },
      { id: 'scoped-only', data: { title: 'Scoped Only', projectId: 'p1' } },
    ];
    H.docsBySource.zettelkasten_nodes = [
      { id: 'shared-1', data: { title: 'Top-Level Old', projectId: 'p1' } },
      { id: 'top-only', data: { title: 'Top Only', projectId: 'p1' } },
    ];
    H.docsBySource.nodes = [
      {
        id: 't1_p1_shared-1',
        data: {
          id: 'shared-1',
          title: 'Canonical Fresh',
          projectId: 'p1',
          centralityScore: 9,
          canonicalKind: 'incident-reported',
        },
      },
      {
        id: 't1_p1_canon-only',
        data: { id: 'canon-only', title: 'Canonical Only', projectId: 'p1' },
      },
    ];

    const res = await performProjectSafetyHealthCheck('p1');
    expect(res).toMatchObject({ nodesTruncated: false });

    const [, nodesArg] = H.calculateComplianceSummary.mock.calls[0] as unknown as [
      string,
      Array<Record<string, unknown>>,
    ];
    expect(nodesArg).toHaveLength(4);
    expect(nodesArg.find((n) => n.id === 'shared-1')).toMatchObject({
      id: 'shared-1',
      title: 'Canonical Fresh',
      centralityScore: 9,
      canonicalKind: 'incident-reported',
    });
    expect(nodesArg.map((n) => n.id).sort()).toEqual([
      'canon-only',
      'scoped-only',
      'shared-1',
      'top-only',
    ]);
    expect(H.loggerWarn).not.toHaveBeenCalled();
  });

  it('sets nodesTruncated=true, slices to SAFETY_ENGINE_NODES_LIMIT, and warns when probe detects overflow', async () => {
    H.docsBySource.nodes = Array.from({ length: SAFETY_ENGINE_NODES_LIMIT + 1 }, (_, i) => ({
      id: `t1_p1_n-${i}`,
      data: { id: `n-${i}`, projectId: 'p1' },
    }));

    const res = await performProjectSafetyHealthCheck('p1');
    expect(res).toMatchObject({ nodesTruncated: true });
    const [, nodesArg] = H.calculateComplianceSummary.mock.calls[0] as unknown as [
      string,
      Array<Record<string, unknown>>,
    ];
    expect(nodesArg).toHaveLength(SAFETY_ENGINE_NODES_LIMIT);
    expect(H.processGlobalSafetyAudit).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ nodesTruncated: true }),
    );
    expect(H.healthCheckSet).toHaveBeenCalledWith(
      expect.objectContaining({ nodesTruncated: true }),
    );
    expect(H.loggerWarn).toHaveBeenCalledWith(
      'safety_engine.nodes_truncated',
      expect.objectContaining({
        projectId: 'p1',
        limit: SAFETY_ENGINE_NODES_LIMIT,
        canonicalTruncated: true,
        zkTruncated: false,
        scopedTruncated: false,
      }),
    );
  });
});
