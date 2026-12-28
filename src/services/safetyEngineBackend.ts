import { parseGeminiJson } from './gemini/parsing';
import { Type } from "@google/genai";
import { createGeminiClient } from './ai/geminiClientFactory.js';
import { processGlobalSafetyAudit, calculateComplianceSummary } from "./geminiBackend.js";
import { logger } from '../utils/logger';
import { AI_MODEL_FAST, AI_MODEL_REASONING } from '../config/aiModels.js';

import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { getGeminiApiKey } from './ai/geminiApiKey.js';


export const SAFETY_ENGINE_NODES_LIMIT = 2000;

export const performProjectSafetyHealthCheck = async (projectId: string) => {
    const db = getFirestore();
    
    // 1. Fetch project data
    const projectRef = db.collection('projects').doc(projectId);
    const projectDoc = await projectRef.get();
    if (!projectDoc.exists) return null;
    
    const reports = await db.collection('projects').doc(projectId).collection('reports').limit(10).get();
    const controls = await db.collection('projects').doc(projectId).collection('controls').get();
    const telemetry = await db.collection('telemetry_events').where('projectId', '==', projectId).limit(20).get();

    // Bridge read across the three Zettelkasten paths (canonical `nodes`,
    // legacy top-level `zettelkasten_nodes`, and legacy tenant-scoped
    // `tenants/{tid}/zettelkasten_nodes`). Each read is bounded with a
    // `limit + 1` probe (PR F5-6) so truncation is surfaced honestly rather
    // than silently omitted. Only canonical `nodes` orders by `updatedAt DESC`
    // because the composite index `(projectId ASC, updatedAt DESC)` already
    // exists there and legacy docs may omit `updatedAt`.
    const probeLimit = SAFETY_ENGINE_NODES_LIMIT + 1;
    const [canonicalNodesSnap, zkNodesSnap, scopedNodesSnap] = await Promise.all([
      db
        .collection('nodes')
        .where('projectId', '==', projectId)
        .orderBy('updatedAt', 'desc')
        .limit(probeLimit)
        .get(),
      db
        .collection('zettelkasten_nodes')
        .where('projectId', '==', projectId)
        .limit(probeLimit)
        .get(),
      db
        .collectionGroup('zettelkasten_nodes')
        .where('projectId', '==', projectId)
        .limit(probeLimit)
        .get(),
    ]);

    const canonicalTruncated = canonicalNodesSnap.docs.length > SAFETY_ENGINE_NODES_LIMIT;
    const zkTruncated = zkNodesSnap.docs.length > SAFETY_ENGINE_NODES_LIMIT;
    const scopedTruncated = scopedNodesSnap.docs.length > SAFETY_ENGINE_NODES_LIMIT;
    const nodesTruncated = canonicalTruncated || zkTruncated || scopedTruncated;
    if (nodesTruncated) {
      logger.warn?.('safety_engine.nodes_truncated', {
        projectId,
        limit: SAFETY_ENGINE_NODES_LIMIT,
        canonicalTruncated,
        zkTruncated,
        scopedTruncated,
      });
    }

    // Legacy sources first, canonical `nodes` last so canonical fields
    // (`canonicalKind`, `centralityScore`, `updatedAt`) win on logical ID
    // collisions while preserving unmigrated legacy-only documents.
    const mergedNodes = new Map<string, { id: string; [k: string]: unknown }>();
    for (const snap of [scopedNodesSnap, zkNodesSnap, canonicalNodesSnap]) {
      for (const d of snap.docs.slice(0, SAFETY_ENGINE_NODES_LIMIT)) {
        const data = d.data() as Record<string, unknown>;
        const logicalId =
          typeof data.id === 'string' && data.id.length > 0 ? data.id : d.id;
        mergedNodes.set(logicalId, { ...data, id: logicalId });
      }
    }
    const nodesArray = Array.from(mergedNodes.values());

    const projectData = {
        name: projectDoc.data()?.name,
        reports: reports.docs.map(d => d.data()),
        controls: controls.docs.map(d => d.data()),
        telemetry: telemetry.docs.map(d => d.data()),
        nodesSummary: nodesArray.map(n => n.id),
        nodesTruncated,
    };

    // 2. Call AI logic
    const auditResult = await processGlobalSafetyAudit(projectId, projectData);
    const complianceSummary = await calculateComplianceSummary(projectId, nodesArray);
    
    // 3. Store result in a "health_checks" collection for historical tracking
    const healthCheckRef = db.collection('projects').doc(projectId).collection('health_checks').doc('latest');
    const result = {
        ...auditResult,
        compliance: complianceSummary,
        nodesTruncated,
        timestamp: FieldValue.serverTimestamp()
    };
    
    await healthCheckRef.set(result);
    
    return result;
};

export const autoValidateTelemetry = async (telemetryEvent: any) => {
    const apiKey = getGeminiApiKey();
    if (!apiKey) return;
    const ai = createGeminiClient({ apiKey: apiKey });
    
    // Simple anomaly detection
    const prompt = `
        Analiza el siguiente evento de telemetría industrial y determina si representa un riesgo inminente o una anomalía que requiera atención inmediata.
        Evento: ${JSON.stringify(telemetryEvent)}
        
        Responde con un JSON:
        { "isAnomalous": boolean, "threatLevel": "None"|"Low"|"Medium"|"High", "reason": "string", "suggestedAction": "string" }
    `;
    
    try {
        const response = await ai.models.generateContent({
            model: AI_MODEL_FAST,
            contents: prompt,
            config: { responseMimeType: "application/json" }
        });
        
        if (!response.text) throw new Error('gemini_empty_response');
        return parseGeminiJson(response);
    } catch (e) {
        logger.error("Error auto-validating telemetry:", e);
        return null;
    }
};

export const predictGlobalIncidents = async (context: string, envContext: string) => {
    const apiKey = getGeminiApiKey();
    if (!apiKey) throw new Error("GEMINI_API_KEY is not configured");
    const ai = createGeminiClient({ apiKey: apiKey });

    const prompt = `
        Analiza el panorama GLOBAL de riesgos para la organización Praeventio.
        
        Contexto operacional (Riesgos Activos):
        ${context}
        
        Contexto Ambiental (Telemetría/Clima/Sismos):
        ${envContext}
        
        Como el "Guardián Supremo", identifica tendencias sistémicas que podrían llevar a incidentes múltiples o fallas en cadena.
    `;

    const response = await ai.models.generateContent({
        model: AI_MODEL_REASONING,
        contents: prompt,
        config: {
            responseMimeType: "application/json",
            responseSchema: {
                type: Type.OBJECT,
                properties: {
                    globalRiskScore: { type: Type.NUMBER },
                    systemicAlerts: { type: Type.ARRAY, items: { type: Type.STRING } },
                    forecast48h: { type: Type.STRING },
                    strategicRecommendations: { type: Type.ARRAY, items: { type: Type.STRING } }
                },
                required: ["globalRiskScore", "systemicAlerts", "forecast48h"]
            }
        }
    });

    if (!response.text) throw new Error('gemini_empty_response');
    return parseGeminiJson(response);
};
