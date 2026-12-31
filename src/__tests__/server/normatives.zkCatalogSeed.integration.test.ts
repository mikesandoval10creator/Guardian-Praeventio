// SPDX-License-Identifier: MIT
// PR Z1 (OLA 1) — Anti-cosmetic integration test verifying that POST /api/normatives/seed
// genuinely emits, materializes, and persists all 78 active OHS_NORMATIVA_NODES plus
// their 51 `instance_of` edges while excluding the 2 obsolete/placeholder entries.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';
import { OHS_NORMATIVA_NODES } from '../../services/zettelkasten/families/ohsNormativaNodeRegistry.js';
import {
  ACTIVE_OHS_NORMATIVA_NODES,
  OBSOLETE_OR_PLACEHOLDER_NORMATIVE_IDS,
} from '../../services/zettelkasten/normativaCatalogSeeder.js';
import { materializeNode } from '../../services/zettelkasten/canonical/materializer.js';
import type { RiskNodePayload } from '../../services/zettelkasten/types.js';

const H = vi.hoisted(() => ({
  db: null as ReturnType<typeof import('../helpers/fakeFirestore').createFakeFirestore> | null,
  roles: {} as Record<string, string | undefined>,
  seq: 0,
}));

vi.mock('firebase-admin', async () => {
  const { adminMock } = await import('../helpers/fakeFirestore');
  const auth = {
    getUser: async (uid: string) => ({
      uid,
      customClaims: { role: H.roles[uid] },
      email: `${uid}@praeventio.test`,
      displayName: `User ${uid}`,
    }),
  };
  return adminMock(() => H.db!, auth);
});

vi.mock('firebase-admin/firestore', async () => {
  const actual = await vi.importActual<typeof import('firebase-admin/firestore')>('firebase-admin/firestore');
  return {
    ...actual,
    getFirestore: () => {
      if (!H.db) throw new Error('H.db not initialized');
      return H.db;
    },
  };
});

vi.mock('firebase-admin/auth', async () => {
  const actual = await vi.importActual<typeof import('firebase-admin/auth')>('firebase-admin/auth');
  return {
    ...actual,
    getAuth: () => ({
      getUser: async (uid: string) => ({
        uid,
        customClaims: { role: H.roles[uid] },
        email: `${uid}@praeventio.test`,
        displayName: `User ${uid}`,
      }),
    }),
  };
});

vi.mock('../../server/middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, res: Response, next: NextFunction) => {
    const uid = req.header('x-test-uid');
    if (!uid) return void res.status(401).json({ error: 'unauthorized' });
    req.user = { uid, email: `${uid}@praeventio.test` } as Request['user'];
    next();
  },
}));

vi.mock('../../server/middleware/idempotencyKey.js', () => ({
  idempotencyKey: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}));

vi.mock('../../services/observability/index.js', () => ({
  getErrorTracker: () => ({ captureException: vi.fn() }),
}));

vi.mock('../../utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../server/services/serverZkNodeWriter.js', () => ({
  serverWriteNodes: async (
    nodes: RiskNodePayload[],
    writeCtx: { projectId: string },
    _actor: { createdBy: string; createdByEmail: string | null },
  ) => {
    const ids: string[] = [];
    for (const payload of nodes) {
      H.seq += 1;
      const zkNodeId = `zk-${H.seq}-${payload.type}`;
      const canonical = materializeNode({
        zkNodeId,
        payload,
        projectId: writeCtx.projectId,
        tenantId: 'tenant-z1',
      });
      await H.db!.collection('nodes').doc(canonical.id).set(canonical as unknown as Record<string, unknown>);
      ids.push(canonical.id);
    }
    return { ok: true, ids };
  },
}));

import normativesRouter, { NORMATIVE_CATALOG_SEED_MANIFEST } from '../../server/routes/normatives.js';
import { createFakeFirestore } from '../helpers/fakeFirestore';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/normatives', normativesRouter);
  return app;
}

beforeEach(() => {
  H.db = createFakeFirestore();
  H.roles = { admin1: 'admin' };
  H.seq = 0;
  H.db._seed('projects/proj-z1', {
    tenantId: 'tenant-z1',
    createdBy: 'admin1',
    members: ['admin1'],
    name: 'Proyecto Z1',
  });
  H.db._seed('projects/proj-z1/members/admin1', { role: 'admin' });
});

describe('Z1 — normatives.ts typed manifest & real catalog emission', () => {
  it('manifest matches all 80 OHS_NORMATIVA_NODES exactly (78 active + 2 excluded)', () => {
    const manifestIds = Object.keys(NORMATIVE_CATALOG_SEED_MANIFEST).sort();
    const catalogIds = OHS_NORMATIVA_NODES.map((n) => n.id).sort();
    expect(manifestIds).toEqual(catalogIds);
    expect(manifestIds).toHaveLength(80);

    const activeIds = Object.entries(NORMATIVE_CATALOG_SEED_MANIFEST)
      .filter(([, status]) => status === 'active')
      .map(([id]) => id)
      .sort();
    const excludedIds = Object.entries(NORMATIVE_CATALOG_SEED_MANIFEST)
      .filter(([, status]) => status === 'obsolete_excluded')
      .map(([id]) => id)
      .sort();

    expect(activeIds).toEqual(ACTIVE_OHS_NORMATIVA_NODES.map((n) => n.id).sort());
    expect(activeIds).toHaveLength(78);
    expect(new Set(excludedIds)).toEqual(OBSOLETE_OR_PLACEHOLDER_NORMATIVE_IDS);
  });

  it('POST /api/normatives/seed materializes all 78 active norms + 51 instance_of edges and excludes obsolete entries', async () => {
    const res = await request(buildApp())
      .post('/api/normatives/seed')
      .set('x-test-uid', 'admin1')
      .send({ projectId: 'proj-z1', seedZkCatalog: true });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.zkCatalog).toEqual({
      nodesWritten: 78,
      edgesEmitted: 51,
      edgesFailed: 0,
    });

    const nodeDocs = [...H.db!._store.entries()]
      .filter(([key]) => key.startsWith('nodes/'))
      .map(([, value]) => value as Record<string, any>);
    expect(nodeDocs).toHaveLength(78);

    const emittedCatalogIds = new Set<string>();
    for (const doc of nodeDocs) {
      expect(doc.type).toBe('Normativa');
      expect(doc.graphLayer).toBe('structural');
      expect(doc.projectId).toBe('proj-z1');
      emittedCatalogIds.add(doc.metadata?.canonicalCatalogId);
    }

    for (const activeNode of ACTIVE_OHS_NORMATIVA_NODES) {
      expect(emittedCatalogIds.has(activeNode.id), `missing materialized node ${activeNode.id}`).toBe(true);
    }
    for (const excludedId of OBSOLETE_OR_PLACEHOLDER_NORMATIVE_IDS) {
      expect(emittedCatalogIds.has(excludedId), `excluded node ${excludedId} must not be seeded`).toBe(false);
    }

    const edgeDocs = [...H.db!._store.entries()]
      .filter(([key]) => key.includes('edges/'))
      .map(([, value]) => value as Record<string, any>);
    expect(edgeDocs).toHaveLength(51);
    for (const edge of edgeDocs) {
      expect(edge.type).toBe('instance_of');
    }
  });
});
