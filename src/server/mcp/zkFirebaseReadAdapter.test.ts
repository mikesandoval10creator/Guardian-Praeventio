import { describe, expect, it } from 'vitest';
import {
  canonicalNodeDocId,
  createZkFirebaseReadAdapter,
  type AdminCollectionLike,
  type AdminDocLike,
  type AdminFirestoreLike,
  type AdminQueryLike,
  type AdminQuerySnapshot,
} from './zkFirebaseReadAdapter';

// ────────────────────────────────────────────────────────────────────────
// Mini in-memory Firestore mock for canonical `nodes` collection
// ────────────────────────────────────────────────────────────────────────

interface FakeNode {
  docId: string;
  data: Record<string, unknown>;
}

function makeFakeFirestore(nodes: FakeNode[]): AdminFirestoreLike {
  const byDocId = new Map<string, FakeNode>();
  for (const n of nodes) byDocId.set(n.docId, n);

  function makeQuery(
    filters: Array<[string, string, unknown]> = [],
    lim = Infinity,
  ): AdminQueryLike {
    return {
      where(field: string, op: string, value: unknown) {
        return makeQuery([...filters, [field, op, value]], lim);
      },
      limit(n: number) {
        return makeQuery(filters, n);
      },
      async get(): Promise<AdminQuerySnapshot> {
        const all = Array.from(byDocId.values()).filter((n) =>
          filters.every(([field, _op, val]) => n.data[field] === val),
        );
        const sliced = all.slice(0, lim);
        return {
          docs: sliced.map((n) => ({
            id: n.docId,
            exists: true,
            data: () => n.data,
          })),
        };
      },
    };
  }

  const nodesCollection: AdminCollectionLike = {
    ...makeQuery(),
    doc(id: string): AdminDocLike {
      return {
        id,
        get: async () => {
          const node = byDocId.get(id);
          return {
            id,
            exists: !!node,
            data: () => node?.data,
          };
        },
        collection() {
          throw new Error('fakeFirestore: unexpected subcollection under nodes');
        },
      };
    },
  };

  return {
    collection(path: string) {
      if (path !== 'nodes') {
        throw new Error(`fakeFirestore: unexpected root collection ${path}`);
      }
      return nodesCollection;
    },
  };
}

const tenantA = 'tenant-a';
const tenantB = 'tenant-b';

const seed: FakeNode[] = [
  {
    docId: canonicalNodeDocId(tenantA, 'p1', 'n1'),
    data: {
      id: 'n1',
      tenantId: tenantA,
      type: 'RISK',
      title: 'Caída altura',
      description: 'Trabajo sobre 1.8m',
      tags: ['altura'],
      connections: ['n2', 'n3'],
      severity: 'critical',
      projectId: 'p1',
      degree: 4,
      centralityScore: 4,
    },
  },
  {
    docId: canonicalNodeDocId(tenantA, 'p1', 'n2'),
    data: {
      id: 'n2',
      tenantId: tenantA,
      type: 'EPP',
      title: 'Arnés',
      description: 'Arnés de cuerpo completo',
      tags: ['altura'],
      connections: ['n1'],
      projectId: 'p1',
      degree: 1,
      centralityScore: 1,
    },
  },
  {
    docId: canonicalNodeDocId(tenantA, 'p1', 'n3'),
    data: {
      id: 'n3',
      tenantId: tenantA,
      type: 'TRAINING',
      title: 'Curso altura',
      description: 'Capacitación 8h',
      tags: ['altura'],
      connections: ['n1', 'n4'],
      projectId: 'p1',
    },
  },
  {
    docId: canonicalNodeDocId(tenantA, 'p2', 'n4'),
    data: {
      id: 'n4',
      tenantId: tenantA,
      type: 'NORMATIVE',
      title: 'DS 594 art 36',
      description: 'Trabajo en altura',
      tags: ['normativa'],
      connections: [],
      projectId: 'p2',
    },
  },
  {
    docId: canonicalNodeDocId(tenantB, 'p1', 'b1'),
    data: {
      id: 'b1',
      tenantId: tenantB,
      type: 'RISK',
      title: 'Riesgo de tenant B',
      description: 'No accesible desde tenant A',
      tags: [],
      connections: [],
      projectId: 'p1',
    },
  },
];

// ────────────────────────────────────────────────────────────────────────
// Tests
// ────────────────────────────────────────────────────────────────────────

describe('zkFirebaseReadAdapter — listAccessibleTenants', () => {
  it('devuelve la whitelist provista', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA, tenantB],
    });
    const list = await adapter.listAccessibleTenants();
    expect(list).toEqual([tenantA, tenantB]);
  });

  it('dedupe la whitelist', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA, tenantA, tenantB, tenantB],
    });
    const list = await adapter.listAccessibleTenants();
    expect(list).toEqual([tenantA, tenantB]);
  });
});

describe('zkFirebaseReadAdapter — getNode', () => {
  it('resuelve el nodo canónico por zkNodeId lógico y expone degree/centralityScore', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const n = await adapter.getNode(tenantA, 'n1');
    expect(n).not.toBeNull();
    expect(n!.id).toBe('n1');
    expect(n!.title).toBe('Caída altura');
    expect(n!.connections).toEqual(['n2', 'n3']);
    expect(n!.degree).toBe(4);
    expect(n!.centralityScore).toBe(4);
  });

  it('soporta docId directo en nodes si coincide tenantId', async () => {
    const fs = makeFakeFirestore([
      {
        docId: 'direct-1',
        data: {
          tenantId: tenantA,
          projectId: 'p1',
          type: 'RISK',
          title: 'Directo',
          degree: 2,
          centralityScore: 2,
        },
      },
    ]);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const n = await adapter.getNode(tenantA, 'direct-1');
    expect(n).toMatchObject({
      id: 'direct-1',
      title: 'Directo',
      degree: 2,
      centralityScore: 2,
    });
  });

  it('no devuelve un doc de otro tenant aunque se conozca el docId directo', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const foreignDocId = canonicalNodeDocId(tenantB, 'p1', 'b1');
    await expect(adapter.getNode(tenantA, foreignDocId)).resolves.toBeNull();
    await expect(adapter.getNode(tenantA, 'b1')).resolves.toBeNull();
  });

  it('tenant no en whitelist → throw', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    await expect(adapter.getNode(tenantB, 'b1')).rejects.toThrow(
      /not in accessible list/,
    );
  });

  it('nodo no existe → null', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const n = await adapter.getNode(tenantA, 'does-not-exist');
    expect(n).toBeNull();
  });

  it('datos faltantes → defaults seguros y omite degree/centralityScore no finitos', async () => {
    const fs = makeFakeFirestore([
      {
        docId: canonicalNodeDocId(tenantA, 'p1', 'sparse'),
        data: {
          id: 'sparse',
          tenantId: tenantA,
          degree: Number.NaN,
          centralityScore: Number.POSITIVE_INFINITY,
        },
      },
    ]);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const n = await adapter.getNode(tenantA, 'sparse');
    expect(n).not.toBeNull();
    expect(n!.type).toBe('UNKNOWN');
    expect(n!.tags).toEqual([]);
    expect(n!.connections).toEqual([]);
    expect(n!.degree).toBeUndefined();
    expect(n!.centralityScore).toBeUndefined();
  });
});

describe('zkFirebaseReadAdapter — listNodes', () => {
  it('lista solo nodos del tenant solicitado desde nodes y aplica cap default 100', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const r = await adapter.listNodes(tenantA, {});
    expect(r.length).toBeLessThanOrEqual(100);
    expect(r).toHaveLength(4);
    expect(r.every((n) => n.tenantId === tenantA)).toBe(true);
    expect(r.find((n) => n.id === 'n1')).toMatchObject({
      degree: 4,
      centralityScore: 4,
    });
  });

  it('filtro por projectId', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const r = await adapter.listNodes(tenantA, { projectId: 'p1' });
    expect(r.every((n) => n.projectId === 'p1' && n.tenantId === tenantA)).toBe(true);
    expect(r).toHaveLength(3);
  });

  it('filtro por type', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const r = await adapter.listNodes(tenantA, { type: 'NORMATIVE' });
    expect(r).toHaveLength(1);
    expect(r[0]!.id).toBe('n4');
  });

  it('filtro por severity', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const r = await adapter.listNodes(tenantA, { severity: 'critical' });
    expect(r).toHaveLength(1);
    expect(r[0]!.id).toBe('n1');
  });

  it('limit respeta cap del adapter (maxListNodes)', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
      maxListNodes: 2,
    });
    const r = await adapter.listNodes(tenantA, { limit: 50 });
    expect(r).toHaveLength(2);
  });

  it('tenant no autorizado → throw', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    await expect(adapter.listNodes(tenantB, {})).rejects.toThrow();
  });
});

describe('zkFirebaseReadAdapter — expandSubgraph', () => {
  it('depth=0 → solo el root', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const r = await adapter.expandSubgraph(tenantA, 'n1', 0);
    expect(r).toHaveLength(1);
    expect(r[0]!.id).toBe('n1');
  });

  it('depth=1 → root + neighbors directos', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const r = await adapter.expandSubgraph(tenantA, 'n1', 1);
    const ids = r.map((n) => n.id).sort();
    expect(ids).toEqual(['n1', 'n2', 'n3']);
  });

  it('depth=2 → expande otro nivel', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const r = await adapter.expandSubgraph(tenantA, 'n1', 2);
    const ids = r.map((n) => n.id).sort();
    expect(ids).toEqual(['n1', 'n2', 'n3', 'n4']);
  });

  it('projectId fences root and traversal via canonical doc IDs — no cruza a otro proyecto', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const r = await adapter.expandSubgraph(tenantA, 'n1', 2, 'p1');
    const ids = r.map((n) => n.id).sort();
    expect(ids).toEqual(['n1', 'n2', 'n3']);
    expect(r.every((n) => n.projectId === 'p1')).toBe(true);
  });

  it('depth capado a 5 (anti-runaway)', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const r = await adapter.expandSubgraph(tenantA, 'n1', 100);
    expect(r.length).toBeGreaterThanOrEqual(4);
  });

  it('maxSubgraphNodes corta la expansión', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
      maxSubgraphNodes: 2,
    });
    const r = await adapter.expandSubgraph(tenantA, 'n1', 5);
    expect(r.length).toBeLessThanOrEqual(2);
  });

  it('root no existe → array vacío', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const r = await adapter.expandSubgraph(tenantA, 'no-existe', 3);
    expect(r).toEqual([]);
  });

  it('tenant no autorizado → throw', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    await expect(adapter.expandSubgraph(tenantB, 'b1', 1)).rejects.toThrow();
  });

  it('depth negativo se trata como 0', async () => {
    const fs = makeFakeFirestore(seed);
    const adapter = createZkFirebaseReadAdapter({
      firestore: fs,
      accessibleTenants: [tenantA],
    });
    const r = await adapter.expandSubgraph(tenantA, 'n1', -5);
    expect(r).toHaveLength(1);
    expect(r[0]!.id).toBe('n1');
  });
});
