// Praeventio Guard — Coach IA RAG HTTP surface.
//
// Bucket HH item #90 companion — three stateless endpoints over the
// `NormativeRagService` class under `src/services/coach/normativeRag.ts`
// + the static `DOMAIN_PROMPTS` from `./prompts.ts`:
//
//   POST /:projectId/coach-rag/search-top-k
//     body: { query, domain, k? }
//     200:  { chunks: NormativeChunk[] }
//
//   POST /:projectId/coach-rag/list-chunks
//     body: {}
//     200:  { chunks: NormativeChunk[] }
//
//   POST /:projectId/coach-rag/get-domain-prompt
//     body: { domain }
//     200:  { prompt: DomainPrompt }
//
//   POST /:projectId/coach-rag/zk-context
//     body: { question, contextUid?, relevantTypes?, maxDepth?, maxNodes?, candidateResponse?, generateAnswer? }
//     200:  { answer, provider, fallbackUsed, isEmpty, keywords, groundingNodeIds, relevantNodes, promptContext, systemInstructions, validation }
//
// Service is instantiated per-request via fromEnv() — Pinecone-backed
// in production (PINECONE_API_KEY + PINECONE_INDEX env vars), in-memory
// CL_PACK fallback otherwise. Pure read at this surface: ingestChunk is
// not exposed (no UI consumer; mutation would not survive across stateless
// requests anyway without the Pinecone path).

import { Router } from 'express';
import { z } from 'zod';
import { verifyAuth } from '../middleware/verifyAuth.js';
import { validate } from '../middleware/validate.js';
import { logger } from '../../utils/logger.js';
import { captureRouteError } from '../middleware/captureRouteError.js';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';
import { NormativeRagService } from '../../services/coach/normativeRag.js';
import { DOMAIN_PROMPTS, type CoachDomain } from '../../services/coach/prompts.js';
import {
  buildZkRagContext,
  type ZkRagContext,
} from '../../services/ai/zkRagContextBuilder.js';
import {
  validateRagResponse,
  type RagValidationResult,
} from '../../services/ai/zkRagResponseValidator.js';
import {
  createZkFirebaseReadAdapter,
  type AdminFirestoreLike,
} from '../mcp/zkFirebaseReadAdapter.js';
import type { ZkNodeRef, ZkReadAdapter } from '../../services/mcp/zettelkastenServer.js';
import type { Request } from 'express';
import { getAiAdapter } from '../../services/ai/index.js';
import { AI_MODEL_FAST_STABLE } from '../../config/aiModels.js';
import {
  isAdminRole,
  isDoctorRole,
  isPlatformOperatorRole,
  isSupervisorRole,
} from '../../types/roles.js';

import { getFirestore } from 'firebase-admin/firestore';
import { scalarRouteParams } from "../http/scalarRouteParams.js";


const router = Router();

async function guard(
  callerUid: string,
  projectId: string,
  res: import('express').Response,
): Promise<boolean> {
  try {
    await assertProjectMember(callerUid, projectId, getFirestore());
  } catch (err) {
    if (err instanceof ProjectMembershipError) {
      res.status(err.httpStatus).json({ error: 'forbidden' });
      return false;
    }
    throw err;
  }
  return true;
}

const COACH_DOMAINS = ['chemical', 'medicine', 'legal'] as const;

// ────────────────────────────────────────────────────────────────────────
// 1. search-top-k
// ────────────────────────────────────────────────────────────────────────

const searchSchema = z.object({
  query: z.string().min(1).max(2000),
  domain: z.enum(COACH_DOMAINS),
  k: z.number().int().min(1).max(50).optional(),
});

router.post(
  '/:projectId/coach-rag/search-top-k',
  verifyAuth,
  validate(searchSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof searchSchema>;
    if (!(await guard(callerUid, projectId, res))) return undefined;
    try {
      const service = NormativeRagService.fromEnv();
      const chunks = await service.searchTopK(body.query, body.domain, body.k ?? 5);
      return res.json({ chunks });
    } catch (err) {
      logger.error?.('coachRag.searchTopK.error', err);
      captureRouteError(err, 'coachRag.searchTopK');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 2. list-chunks
// ────────────────────────────────────────────────────────────────────────

const emptySchema = z.object({}).strict();

router.post(
  '/:projectId/coach-rag/list-chunks',
  verifyAuth,
  validate(emptySchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    if (!(await guard(callerUid, projectId, res))) return undefined;
    try {
      const service = NormativeRagService.fromEnv();
      // Strip embeddings from list output — they're high-dim vectors that
      // bloat payloads and aren't useful at the HTTP surface.
      const chunks = service
        .listChunks()
        .map(({ embedding, ...rest }) => rest);
      return res.json({ chunks });
    } catch (err) {
      logger.error?.('coachRag.listChunks.error', err);
      captureRouteError(err, 'coachRag.listChunks');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 3. get-domain-prompt
// ────────────────────────────────────────────────────────────────────────

const promptSchema = z.object({
  domain: z.enum(COACH_DOMAINS),
});

router.post(
  '/:projectId/coach-rag/get-domain-prompt',
  verifyAuth,
  validate(promptSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const { projectId } = scalarRouteParams(req.params);
    const body = req.body as z.infer<typeof promptSchema>;
    if (!(await guard(callerUid, projectId, res))) return undefined;
    try {
      const prompt = DOMAIN_PROMPTS[body.domain as CoachDomain];
      return res.json({ prompt });
    } catch (err) {
      logger.error?.('coachRag.getDomainPrompt.error', err);
      captureRouteError(err, 'coachRag.getDomainPrompt');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

// ────────────────────────────────────────────────────────────────────────
// 4. zk-context — Zettelkasten RAG context + citation-enforced synthesis
// ────────────────────────────────────────────────────────────────────────

const CANONICAL_EMPTY_ANSWER = 'no tengo info en el grafo del tenant';

function isPrivilegedPiiCaller(user: Request['user']): boolean {
  if (!user) return false;
  if (user.admin) return true;
  const rolesToCheck: unknown[] = [
    user.role,
    ...(Array.isArray(user.roles) ? user.roles : []),
  ];
  return rolesToCheck.some(
    (role) =>
      isAdminRole(role) ||
      isSupervisorRole(role) ||
      isDoctorRole(role) ||
      isPlatformOperatorRole(role),
  );
}

function sanitizePiiText(text: string): string {
  return text
    .replace(/\b\d{1,2}\.\d{3}\.\d{3}-[\dkK]\b/g, '[RUT omitido]')
    .replace(/\b\d{7,8}-[\dkK]\b/g, '[RUT omitido]')
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, '[correo omitido]')
    .replace(/\+\d{1,3}\s?\d{6,12}/g, '[teléfono omitido]');
}

function canViewWorkerMetadataNode(node: ZkNodeRef, allowWorkerPiiNodes: boolean): boolean {
  if (allowWorkerPiiNodes) return true;
  return !(node.metadata && 'workerRut' in node.metadata);
}

function sanitizeNodeForRag(node: ZkNodeRef): ZkNodeRef {
  return {
    ...node,
    title: sanitizePiiText(node.title),
    description: sanitizePiiText(node.description),
  };
}

function createPrivacyFilteredZkAdapter(
  inner: ZkReadAdapter,
  allowWorkerPiiNodes: boolean,
): ZkReadAdapter {
  return {
    listAccessibleTenants: () => inner.listAccessibleTenants(),
    async getNode(tenantId, nodeId) {
      const node = await inner.getNode(tenantId, nodeId);
      if (!node || !canViewWorkerMetadataNode(node, allowWorkerPiiNodes)) return null;
      return sanitizeNodeForRag(node);
    },
    async listNodes(tenantId, filter) {
      const nodes = await inner.listNodes(tenantId, filter);
      return nodes
        .filter((node) => canViewWorkerMetadataNode(node, allowWorkerPiiNodes))
        .map(sanitizeNodeForRag);
    },
    async expandSubgraph(tenantId, rootNodeId, depth, projectId) {
      const nodes = await inner.expandSubgraph(tenantId, rootNodeId, depth, projectId);
      return nodes
        .filter((node) => canViewWorkerMetadataNode(node, allowWorkerPiiNodes))
        .map(sanitizeNodeForRag);
    },
  };
}

function buildDeterministicGroundedAnswer(context: ZkRagContext): string {
  if (context.isEmpty || context.relevantNodes.length === 0) {
    return CANONICAL_EMPTY_ANSWER;
  }
  const lines = context.relevantNodes.slice(0, 5).map((node) => {
    const title = sanitizePiiText(node.title || node.type);
    const desc = sanitizePiiText(node.description);
    const summary = desc ? `${title}: ${desc}` : title;
    return `- ${node.type}: ${summary} [${node.id}]`;
  });
  return `Información relevante del grafo preventivo (solo referencia informativa):\n${lines.join('\n')}`;
}

const zkContextSchema = z.object({
  question: z.string().trim().min(1).max(2000),
  contextUid: z.string().trim().min(1).max(256).optional(),
  relevantTypes: z.array(z.string().min(1).max(64)).min(1).max(20).optional(),
  maxDepth: z.number().int().min(1).max(2).optional(),
  maxNodes: z.number().int().min(1).max(20).optional(),
  candidateResponse: z.string().min(1).max(4000).optional(),
  generateAnswer: z.boolean().optional(),
});

router.post(
  '/:projectId/coach-rag/zk-context',
  verifyAuth,
  validate(zkContextSchema),
  async (req, res) => {
    const callerUid = req.user?.uid;
    if (!callerUid) return res.status(401).json({ error: 'unauthorized' });
    const { projectId } = scalarRouteParams(req.params);
    const body = req.validated as z.infer<typeof zkContextSchema>;

    if (!(await guard(callerUid, projectId, res))) return undefined;

    try {
      const db = getFirestore();
      const projectSnap = await db.collection('projects').doc(projectId).get();
      const projectData = projectSnap.exists
        ? (projectSnap.data() as { tenantId?: unknown } | undefined)
        : undefined;
      const tenantId =
        typeof projectData?.tenantId === 'string' && projectData.tenantId.length > 0
          ? projectData.tenantId
          : null;
      if (!tenantId) {
        return res.status(404).json({ error: 'tenant_not_found' });
      }

      const allowWorkerPiiNodes = isPrivilegedPiiCaller(req.user);
      const rawAdapter = createZkFirebaseReadAdapter({
        firestore: db as unknown as AdminFirestoreLike,
        accessibleTenants: [tenantId],
      });
      const adapter = createPrivacyFilteredZkAdapter(rawAdapter, allowWorkerPiiNodes);

      const ragContext = await buildZkRagContext(
        {
          question: body.question,
          tenantId,
          contextUid: body.contextUid,
          contextProjectId: projectId,
          relevantTypes: body.relevantTypes,
          maxDepth: body.maxDepth,
          maxNodes: body.maxNodes,
        },
        adapter,
      );

      const deterministicFallback = buildDeterministicGroundedAnswer(ragContext);
      let answer = deterministicFallback;
      let provider: string = 'deterministic-fallback';
      let fallbackUsed = ragContext.isEmpty;
      let validation: RagValidationResult = validateRagResponse(
        { text: answer },
        { groundingNodeIds: ragContext.groundingNodeIds },
      );

      if (body.candidateResponse) {
        validation = validateRagResponse(
          { text: body.candidateResponse },
          { groundingNodeIds: ragContext.groundingNodeIds },
        );
        if (validation.ok) {
          answer = body.candidateResponse;
          provider = 'candidate-validated';
          fallbackUsed = false;
        } else {
          answer = deterministicFallback;
          provider = 'deterministic-fallback';
          fallbackUsed = true;
        }
      } else if (body.generateAnswer && !ragContext.isEmpty) {
        const aiAdapter = getAiAdapter();
        if (aiAdapter.name !== 'noop' && aiAdapter.isAvailable) {
          try {
            const generated = await aiAdapter.generate({
              model: AI_MODEL_FAST_STABLE,
              prompt: `${ragContext.promptContext}\n\nPregunta del usuario: ${body.question}`,
              systemInstruction: ragContext.systemInstructions,
              temperature: 0.2,
              maxOutputTokens: 600,
            });
            const aiText = generated.text.trim();
            if (aiText.length > 0) {
              const aiValidation = validateRagResponse(
                { text: aiText },
                { groundingNodeIds: ragContext.groundingNodeIds },
              );
              validation = aiValidation;
              if (aiValidation.ok) {
                answer = aiText;
                provider = generated.provider;
                fallbackUsed = false;
              } else {
                answer = deterministicFallback;
                provider = 'deterministic-fallback';
                fallbackUsed = true;
              }
            } else {
              fallbackUsed = true;
            }
          } catch (aiErr) {
            logger.warn('coachRag.zkContext.aiFallback', {
              projectId,
              provider: aiAdapter.name,
              err: aiErr instanceof Error ? aiErr.message : String(aiErr),
            });
            fallbackUsed = true;
          }
        } else {
          fallbackUsed = true;
        }
      }

      return res.json({
        answer,
        provider,
        fallbackUsed,
        isEmpty: ragContext.isEmpty,
        keywords: ragContext.keywords,
        groundingNodeIds: Array.from(ragContext.groundingNodeIds),
        relevantNodes: ragContext.relevantNodes,
        promptContext: ragContext.promptContext,
        systemInstructions: ragContext.systemInstructions,
        validation,
      });
    } catch (err) {
      logger.error?.('coachRag.zkContext.error', err);
      captureRouteError(err, 'coachRag.zkContext');
      return res.status(500).json({ error: 'internal_error' });
    }
  },
);

export default router;
