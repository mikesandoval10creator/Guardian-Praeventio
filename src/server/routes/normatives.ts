// Praeventio Guard — Bloque E3 (server-side writes + audit).
//
// Normatives seeding moved from the client to an audited server endpoint,
// mirroring E1 (workers archive, PR #1212). The Normatives page used to
// `addDoc` the baseline legal-library metadata straight from the browser: the
// write was permitted by firestore.rules (`allow write: if isAdmin()`, an
// unforgeable claim check) but NO `audit_logs` row was ever written — a
// violation of the audit-log invariant (CLAUDE.md #3). Every state-changing
// operation must leave an audit trail; a legal-corpus mutation is exactly the
// kind of change auditors ask about.
//
// This endpoint is the audited path the UI now calls:
//   • POST /api/normatives/seed   (verifyAuth + admin role)
//
// Authorization: the caller must carry an admin/gerente custom claim, mirroring
// firestore.rules' `isAdmin()` write gate for `normatives/{id}`. The identity is
// read from the VERIFIED token (`req.user` / Admin Auth), never from the body.
//
// The seed is IDEMPOTENT: an existing normative (matched by `code`) is left
// untouched, so re-running is safe. Only newly-created codes are written and
// counted. The normative payload is PUBLIC Chilean/international regulation
// (Ley 16.744, DS 594, DS 44/2024, …) — no PII, nothing sent to an external
// API from here.

import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { retrieveNativeNormative } from '../rag/publicLawReader.js';

import { verifyAuth } from '../middleware/verifyAuth.js';
import { idempotencyKey } from '../middleware/idempotencyKey.js';
import { auditServerEvent } from '../middleware/auditLog.js';
import { isAdminRole } from '../../types/roles.js';
import { logger } from '../../utils/logger.js';
import { getErrorTracker } from '../../services/observability/index.js';

import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';
import { serverWriteNodes } from '../services/serverZkNodeWriter.js';
import { buildEdge } from '../../services/zettelkasten/edges.js';
import { buildEdgeStore } from '../../services/zettelkasten/edgeStoreFirestore.js';
import {
  seedNormativaCatalogToProject,
  type NormativaCatalogSeedResult,
} from '../../services/zettelkasten/normativaCatalogSeeder.js';
import type { OhsNormativaZkNodeType } from '../../services/zettelkasten/types.js';

/**
 * PR Z1 (OLA 1) — Compile-time checked contract for all 80 OHS_NORMATIVA_NODES.
 * Does NOT duplicate runtime seeding: `seedNormativaCatalogToProject` remains
 * the sole dynamic seeder (78 active nodes + 51 `instance_of` edges; 2 obsolete/
 * placeholder entries excluded from active seeding and verified by integration test).
 */
export const NORMATIVE_CATALOG_SEED_MANIFEST: Readonly<
  Record<OhsNormativaZkNodeType, 'active' | 'obsolete_excluded'>
> = {
  'norma-DS-54': 'active',
  'norma-DS-40': 'active',
  'norma-DS-76': 'active',
  'norma-DS-132': 'active',
  'norma-DS-594': 'active',
  'norma-DS-66': 'active',
  'norma-DS-43': 'active',
  'norma-DS-248': 'active',
  'norma-DS-144': 'active',
  'norma-DS-28': 'active',
  'norma-Ley-16744': 'active',
  'norma-ISO-45001': 'active',
  'norma-OHSAS-18001': 'obsolete_excluded',
  'norma-NCh-432': 'active',
  'norma-NCh-1646': 'active',
  'norma-NCh-Elec-4': 'active',
  'norma-NIOSH-42-CFR-84': 'active',
  'norma-NFPA-14': 'active',
  'norma-NFPA-30': 'active',
  'norma-OSHA-1926-451': 'active',
  'norma-OSHA-1910-146': 'active',
  'norma-IEC-61400-2': 'active',
  'norma-Eurocodigo-7': 'active',
  'norma-Pasquill-Gifford': 'active',
  'norma-art': 'obsolete_excluded',
  'norma-resolucion-1500-SERNAGEOMIN': 'active',
  'norma-DS-594-Art-3': 'active',
  'norma-DS-594-Art-9': 'active',
  'norma-DS-594-Art-21': 'active',
  'norma-DS-594-Art-23': 'active',
  'norma-DS-594-Art-32': 'active',
  'norma-DS-594-Art-33': 'active',
  'norma-DS-594-Art-35': 'active',
  'norma-DS-594-Art-41': 'active',
  'norma-DS-594-Art-49': 'active',
  'norma-DS-594-Art-53': 'active',
  'norma-DS-594-Art-57': 'active',
  'norma-DS-594-Art-61': 'active',
  'norma-DS-594-Art-65': 'active',
  'norma-DS-594-Art-72': 'active',
  'norma-DS-594-Art-78': 'active',
  'norma-DS-594-Art-103': 'active',
  'norma-DS-594-Art-110': 'active',
  'norma-DS-132-Art-32': 'active',
  'norma-DS-132-Art-74': 'active',
  'norma-DS-132-Art-75': 'active',
  'norma-DS-132-Art-201': 'active',
  'norma-DS-132-Art-220': 'active',
  'norma-DS-40-Art-14': 'active',
  'norma-DS-40-Art-21': 'active',
  'norma-DS-54-Art-1': 'active',
  'norma-DS-54-Art-24': 'active',
  'norma-DS-76-Art-3': 'active',
  'norma-DS-76-Art-7': 'active',
  'norma-DS-43-Art-22': 'active',
  'norma-DS-43-Art-46': 'active',
  'norma-DS-66-Art-43': 'active',
  'norma-DS-248-Art-12': 'active',
  'norma-DS-248-Art-31': 'active',
  'norma-DS-28-Art-4': 'active',
  'norma-Ley-16744-Art-66': 'active',
  'norma-Ley-16744-Art-68': 'active',
  'norma-ISO-45001-Cap-6': 'active',
  'norma-ISO-45001-Cap-8': 'active',
  'norma-ISO-45001-Cap-10': 'active',
  'norma-NCh-432-Cap-5': 'active',
  'norma-NCh-1646-Cap-3': 'active',
  'norma-NCh-Elec-4-Sec-9': 'active',
  'norma-NCh-Elec-4-Sec-13': 'active',
  'norma-NFPA-14-Cap-7': 'active',
  'norma-NFPA-30-Cap-9': 'active',
  'norma-OSHA-1926-451-b': 'active',
  'norma-OSHA-1910-146-c': 'active',
  'norma-NIOSH-42-CFR-84-N95': 'active',
  'norma-Eurocodigo-7-Sec-2': 'active',
  'norma-IEC-61400-2-Cap-7': 'active',
  'norma-resolucion-1500-Art-5': 'active',
  'norma-SUSESO-Circular-3241': 'active',
  'norma-SUSESO-Circular-3596': 'active',
  'norma-SUSESO-Protocolo-PLANESI': 'active',
};

function sentryCapture(
  err: unknown,
  context: { endpoint?: string; trigger?: string; tags?: Record<string, string | number | boolean | null | undefined> },
): void {
  try {
    getErrorTracker().captureException(
      err instanceof Error ? err : new Error(String(err)),
      context as never,
    );
  } catch (e) {
    logger.warn?.('observability_capture_failed', { message: (e as Error)?.message });
  }
}

/**
 * Baseline legal-library metadata for the Normatives UI listing. This is the
 * same public corpus the client previously seeded inline — moved server-side so
 * the write is audited and the identity is server-stamped. `lastReview` is
 * stamped server-side at write time (ISO string).
 */
interface SeedNormative {
  title: string;
  code: string;
  category: string;
  description: string;
}

const BASELINE_NORMATIVES: readonly SeedNormative[] = [
  {
    title: 'Ley 16.744: Seguro Social contra Riesgos de Accidentes del Trabajo y Enfermedades Profesionales',
    code: 'Ley 16.744',
    category: 'Seguridad Social',
    description:
      'Establece normas sobre accidentes del trabajo y enfermedades profesionales. Es la piedra angular de la seguridad laboral en Chile.',
  },
  {
    title: 'Decreto Supremo 594: Reglamento sobre Condiciones Sanitarias y Ambientales Básicas en los Lugares de Trabajo',
    code: 'DS 594',
    category: 'Higiene y Salud',
    description:
      'Establece las condiciones sanitarias y ambientales básicas que debe cumplir todo lugar de trabajo.',
  },
  {
    title: 'Decreto Supremo 44/2024: Reglamento sobre Prevención de Riesgos Profesionales (reemplaza al DS 40/1969, derogado 01-02-2025)',
    code: 'DS 44/2024',
    category: 'Prevención',
    description:
      'Establece normas sobre la organización y funcionamiento de los Departamentos de Prevención de Riesgos. Reemplaza al DS 40/1969 (derogado).',
  },
  {
    title: 'Decreto Supremo 44/2024: Constitución y Funcionamiento de los Comités Paritarios de Higiene y Seguridad (ex DS 54/1969, derogado 01-02-2025)',
    code: 'DS 44/2024',
    category: 'Comités Paritarios',
    description:
      'Regula la formación y funciones de los Comités Paritarios en empresas con más de 25 trabajadores. Materia antes regida por el DS 54/1969, derogado por el DS 44/2024.',
  },
  {
    title: 'Decreto Supremo 18: Certificación de Calidad de Elementos de Protección Personal contra Riesgos Ocupacionales',
    code: 'DS 18',
    category: 'EPP',
    description:
      'Establece normas sobre la certificación de calidad de los EPP comercializados en el país.',
  },
  {
    title: 'Ley 21.096: Consagra el Derecho a la Protección de Datos Personales',
    code: 'Ley 21.096',
    category: 'Privacidad',
    description:
      'Regula el tratamiento de datos personales y crea la Agencia de Protección de Datos.',
  },
  {
    title: 'Ley 20.123: Regula Trabajo en Régimen de Subcontratación',
    code: 'Ley 20.123',
    category: 'Subcontratación',
    description:
      'Establece las responsabilidades de la empresa principal en materia de seguridad y salud para trabajadores subcontratados.',
  },
] as const;

const normativesRouter = Router();

// Experimental, opt-in public corpus lookup shared with MCP. No tenant/project
// records are read; no model, embeddings, writes or provider fallback. The local
// per-UID bucket is an abuse bound, not a distributed billing quota.
const normativeSearchLimiter = rateLimit({
  windowMs: 60_000, limit: 6,
  keyGenerator: req => req.user!.uid,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'rate_limited' },
});
const searchSchema = z.object({ query: z.string().max(2000).trim().min(4) }).strict();
normativesRouter.post('/search', verifyAuth, normativeSearchLimiter, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const parsed = searchSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid_payload' });
  try {
    const result = await retrieveNativeNormative(parsed.data.query);
    if (result.reason === 'store_unavailable') {
      return res.status(503).json({ error: 'normative_store_unavailable' });
    }
    return res.json(result);
  } catch {
    // Neither the query nor storage SDK errors may enter logs or responses.
    return res.status(503).json({ error: 'normative_store_unavailable' });
  }
});

// POST /api/normatives/seed — audited, idempotent baseline seed.
// Audit-2026-12-22: idempotencyKey() closes the concurrent seed race on
// `where('code', ...)` + `.add()` and replays `createdCodes` on retry.
// PR F8-1 (Ola 4): optional `projectId` also seeds the 78 active
// OHS_NORMATIVA_NODES into the ZK graph and emits their 51 `instance_of` edges.
const seedBodySchema = z
  .object({
    projectId: z.string().trim().min(1).max(128).optional(),
    seedZkCatalog: z.boolean().optional(),
  })
  .passthrough();

normativesRouter.post('/seed', verifyAuth, idempotencyKey(), async (req, res) => {
  const callerUid = req.user!.uid;
  const parsedBody = seedBodySchema.safeParse(req.body ?? {});
  if (!parsedBody.success) {
    return res.status(400).json({ error: 'invalid_payload' });
  }
  const { projectId, seedZkCatalog } = parsedBody.data;
  const shouldSeedZk = Boolean(projectId) && seedZkCatalog !== false;

  try {
    // Mirror firestore.rules `isAdmin()` write gate — the role comes from the
    // verified token's custom claims, never the request body.
    const callerRecord = await getAuth().getUser(callerUid);
    if (!isAdminRole(callerRecord.customClaims?.role)) {
      return res
        .status(403)
        .json({ error: 'Forbidden: Requires admin role to seed normatives' });
    }

    const db = getFirestore();
    if (shouldSeedZk && projectId) {
      try {
        await assertProjectMember(callerUid, projectId, db);
      } catch (err) {
        if (err instanceof ProjectMembershipError) {
          return res.status(err.httpStatus).json({ error: 'forbidden' });
        }
        throw err;
      }
    }

    const nowIso = new Date().toISOString();
    const createdCodes: string[] = [];

    // Idempotent write: skip any code that already exists.
    for (const norm of BASELINE_NORMATIVES) {
      const existing = await db
        .collection('normatives')
        .where('code', '==', norm.code)
        .limit(1)
        .get();
      if (!existing.empty) continue;

      await db.collection('normatives').add({
        title: norm.title,
        code: norm.code,
        category: norm.category,
        description: norm.description,
        status: 'active',
        lastReview: nowIso,
        // Provenance — server-stamped from the verified token.
        seededBy: callerUid,
        seededAt: nowIso,
      });
      createdCodes.push(norm.code);
    }

    let zkCatalog: NormativaCatalogSeedResult | undefined;
    if (shouldSeedZk && projectId) {
      try {
        let tenantId: string | undefined;
        const projSnap = await db.collection('projects').doc(projectId).get();
        if (projSnap.exists) {
          const projData = projSnap.data() as { tenantId?: unknown } | undefined;
          if (typeof projData?.tenantId === 'string' && projData.tenantId.length > 0) {
            tenantId = projData.tenantId;
          }
        }
        const edgeStore = buildEdgeStore(db);
        zkCatalog = await seedNormativaCatalogToProject(
          { projectId, tenantId, createdBy: callerUid },
          {
            writeNodes: (nodes, writeCtx) =>
              serverWriteNodes(nodes, writeCtx, {
                createdBy: callerUid,
                createdByEmail: req.user?.email ?? null,
              }),
            createEdge: async (input) => {
              await edgeStore.saveEdge(
                buildEdge({
                  fromNodeId: input.fromNodeId,
                  toNodeId: input.toNodeId,
                  type: input.type,
                  tenantId: input.tenantId,
                  createdBy: input.createdBy,
                  projectId: input.projectId,
                }),
              );
            },
            onEdgeError: (edge, err) => {
              logger.warn?.('normatives_seed_instance_of_edge_failed', {
                projectId,
                fromNodeId: edge.fromNodeId,
                toNodeId: edge.toNodeId,
                err: err instanceof Error ? err.message : String(err),
              });
            },
          },
        );
      } catch (zkErr) {
        logger.warn?.('normatives_seed_zk_catalog_failed', {
          projectId,
          uid: callerUid,
          err: zkErr instanceof Error ? zkErr.message : String(zkErr),
        });
      }
    }

    // CLAUDE.md #3/#14 — audit the state change. A failure here is severe but
    // must never convert a successful seed into a 5xx.
    try {
      await auditServerEvent(req, 'normatives.seed', 'normatives', {
        createdCount: createdCodes.length,
        createdCodes,
        totalBaseline: BASELINE_NORMATIVES.length,
        ...(zkCatalog ? { zkCatalog } : {}),
      });
    } catch (auditErr) {
      logger.error('audit_event_failed', {
        action: 'normatives.seed',
        uid: callerUid,
        err: auditErr instanceof Error ? auditErr.message : String(auditErr),
      });
      sentryCapture(auditErr, {
        endpoint: 'POST /api/normatives/seed',
        trigger: 'audit',
        tags: { uid: callerUid },
      });
    }

    return res.json({
      success: true,
      created: createdCodes.length,
      createdCodes,
      ...(zkCatalog ? { zkCatalog } : {}),
    });
  } catch (error: any) {
    logger.error('normatives_seed_failed', { uid: callerUid, err: error?.message });
    sentryCapture(error, { endpoint: 'POST /api/normatives/seed', tags: { uid: callerUid } });
    return res.status(500).json({
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : error?.message,
    });
  }
});

export default normativesRouter;
export { BASELINE_NORMATIVES };
