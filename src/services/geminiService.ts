import { z } from 'zod';
import { auth } from './firebase';
import { apiAuthHeaders } from '../lib/apiAuth';
import { logger } from '../utils/logger';
import type { SafetyVisualSpec, SafetyVisualResult } from './gemini/imageGen';
import { normalizeSafetyCapsule, type SafetyCapsuleDto } from '../lib/safetyCapsule';
import {
  normalizePredictiveForecast,
  normalizeSafetyForecast,
  normalizeAccidentPredictions,
  normalizeSiteMapDensity,
  type PredictiveForecastDto,
  type SafetyForecastDto,
  type AccidentPredictionsDto,
  type SiteMapDensityDto,
} from '../lib/aiForecast';

export interface GeminiCallOptions { readonly signal?: AbortSignal }

const callGeminiAPI = async (action: string, args: any[], options: GeminiCallOptions = {}) => {
  const callerSignal = options.signal;
  if (callerSignal?.aborted) throw new DOMException('Solicitud cancelada.', 'AbortError');
  try {
    // Plan v2 B3 — usar apiAuthHeaders() en lugar de construir Bearer
    // manualmente, para que el path E2E (MODE=test) inyecte el header
    // sintético `E2E <secret>:<uid>` que `verifyAuth` acepta. Antes:
    // los specs de Playwright full-stack con `getIdToken()` en E2E
    // recibían 401 silencioso.
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(await apiAuthHeaders()),
    };

    if (callerSignal?.aborted) throw new DOMException('Solicitud cancelada.', 'AbortError');
    const response = await fetch('/api/gemini', {
      method: 'POST',
      headers,
      body: JSON.stringify({ action, args }),
      ...(callerSignal ? { signal: callerSignal } : {}),
    });
    if (!response.ok) {
      throw new Error(`API error: ${response.statusText}`);
    }
    const data = await response.json();
    if (callerSignal?.aborted) throw new DOMException('Solicitud cancelada.', 'AbortError');
    if (data.error) {
      throw new Error(data.error);
    }
    return data.result;
  } catch (error) {
    if (callerSignal?.aborted) throw new DOMException('Solicitud cancelada.', 'AbortError');
    logger.error(`Error calling Gemini API for ${action}:`, error);
    throw error;
  }
};

export const generateEmbeddingsBatch = async (texts: string[]): Promise<number[][]> => callGeminiAPI('generateEmbeddingsBatch', [texts]);
// B4 — generate a safety poster / procedure-step illustration (see gemini/imageGen).
export const generateSafetyVisual = async (spec: SafetyVisualSpec): Promise<SafetyVisualResult> => callGeminiAPI('generateSafetyVisual', [spec]);
export const autoConnectNodes = async (newNode: any, existingNodes: any[]): Promise<string[]> => callGeminiAPI('autoConnectNodes', [newNode, existingNodes]);
export const semanticSearch = async (query: string, nodes: any[], topK: number = 3, projectId?: string, options?: GeminiCallOptions): Promise<any[]> => callGeminiAPI('semanticSearch', [query, nodes, topK, projectId], options);
export const analyzeFastCheck = async (observation: string) => callGeminiAPI('analyzeFastCheck', [observation]);
export const predictGlobalIncidents = async (context: string, envContext: string) => callGeminiAPI('predictGlobalIncidents', [context, envContext]);
export const analyzeRiskWithAI = async (description: string, nodesContext: string, industry?: string) => callGeminiAPI('analyzeRiskWithAI', [description, nodesContext, industry]);
export const analyzePostureWithAI = async (base64Image: string, mimeType: string) => callGeminiAPI('analyzePostureWithAI', [base64Image, mimeType]);
export const generateEmergencyPlan = async (projectName: string, context: string, industry?: string) => callGeminiAPI('generateEmergencyPlan', [projectName, context, industry]);
export const analyzeSafetyImage = async (base64Image: string, mimeType: string, context: string) => callGeminiAPI('analyzeSafetyImage', [base64Image, mimeType, context]);
export const generateISOAuditChecklist = async (topic: string, context: string) => callGeminiAPI('generateISOAuditChecklist', [topic, context]);
export const generatePTS = async (taskName: string, taskDescription: string, riskLevel: string, normative: string, glossary: any, envContext: string, zkContext: string, documentType: string) => callGeminiAPI('generatePTS', [taskName, taskDescription, riskLevel, normative, glossary, envContext, zkContext, documentType]);
export const generatePTSWithManufacturerData = async (taskName: string, taskDescription: string, machineryDetails: string, riskLevel: string, normative: string, glossary: any, envContext: string, zkContext: string, documentType: string) => callGeminiAPI('generatePTSWithManufacturerData', [taskName, taskDescription, machineryDetails, riskLevel, normative, glossary, envContext, zkContext, documentType]);
export const generateEmergencyScenario = async (context: string) => callGeminiAPI('generateEmergencyScenario', [context]);
export const generateRealisticIoTEvent = async (context: string) => callGeminiAPI('generateRealisticIoTEvent', [context]);
export const processDocumentToNodes = async (text: string) => callGeminiAPI('processDocumentToNodes', [text]);
export const processDocumentToNodesDetailed = async (
  text: string,
  chunksOverride?: Array<{ chunkIndex: number; chunkText: string }>,
) => callGeminiAPI('processDocumentToNodesDetailed', [text, chunksOverride]);
export const simulateRiskPropagation = async (nodeTitle: string, context: string) => callGeminiAPI('simulateRiskPropagation', [nodeTitle, context]);
export const enrichNodeData = async (nodeData: any) => callGeminiAPI('enrichNodeData', [nodeData]);
export const analyzeRootCauses = async (riskTitle: string, riskDescription: string, context: string) => callGeminiAPI('analyzeRootCauses', [riskTitle, riskDescription, context]);
export const queryBCN = async (query: string) => callGeminiAPI('queryBCN', [query]);
export const getChatResponse = async (message: string, context: string, history: { role: string, content: string }[] = [], detailLevel: number = 1, domain: string = 'general', options?: GeminiCallOptions) => callGeminiAPI('getChatResponse', [message, context, history, detailLevel, domain], options);

/**
 * Coach IA por dominio — deriva el dominio del Asesor desde el pathname actual,
 * para que El Guardián especialice su lente (medicina/ergonomía/emergencias/SST).
 * Puro + exportado para unit-testearlo. Default 'general'.
 */
export function detectAsesorDomain(pathname: string): string {
  const p = (pathname || '').toLowerCase();
  if (/\/(medicine|medicina|health|salud|vigilancia|aptitud)/.test(p)) return 'medicina';
  if (/\/(ergonom|reba|rula|tmert)/.test(p)) return 'ergonomia';
  if (/\/(emergenc|evacua|sos|brigad|sismic|tsunami|drill|simulacro)/.test(p)) return 'emergencias';
  if (/\/(risk|riesgo|iper|permit|permiso|incident|control|prevenc|sst)/.test(p)) return 'sst';
  return 'general';
}
export const getSafetyAdvice = async (weather: any) => callGeminiAPI('getSafetyAdvice', [weather]);
export const generateActionPlan = async (findingTitle: string, findingDescription: string = '', severity: string = 'Media', workerProposal?: string) => callGeminiAPI('generateActionPlan', [findingTitle, findingDescription, severity, workerProposal]);
export const generateSafetyReport = async (reportType: 'PTS' | 'PE' | 'AST', context: string) => callGeminiAPI('generateSafetyReport', [reportType, context]);
export const auditAISuggestion = async (suggestion: string, context: string) => callGeminiAPI('auditAISuggestion', [suggestion, context]);
export const generatePersonalizedSafetyPlan = async (workerName: string, role: string, history: string, projectRisks: string) => callGeminiAPI('generatePersonalizedSafetyPlan', [workerName, role, history, projectRisks]);
export const analyzeDocumentCompliance = async (documentText: string, normativeContext: string) => callGeminiAPI('analyzeDocumentCompliance', [documentText, normativeContext]);
export const generateTrainingRecommendations = async (workerName: string, workerRole: string, context: string) => callGeminiAPI('generateTrainingRecommendations', [workerName, workerRole, context]);
const incidentInvestigationSchema = z.object({
  summary: z.string(),
  immediateCauses: z.array(z.string()),
  rootCauses: z.array(z.string()),
  correctiveActions: z.array(z.object({ action: z.string(), priority: z.enum(['Alta', 'Media', 'Baja']) })),
  globalRiskLesson: z.object({ title: z.string(), description: z.string() }).optional(),
  legalRequirementNote: z.string().optional(),
});
export type IncidentInvestigationResult = z.infer<typeof incidentInvestigationSchema>;

export const investigateIncidentWithAI = async (incidentTitle: string, incidentDescription: string, context: string, options: GeminiCallOptions = {}): Promise<IncidentInvestigationResult> => {
  const result = incidentInvestigationSchema.safeParse(await callGeminiAPI('investigateIncidentWithAI', [incidentTitle, incidentDescription, context], options));
  if (!result.success) throw new Error('invalid_incident_analysis');
  return result.data;
};
export const auditProjectComplianceWithAI = async (projectName: string, projectContext: string, normativeContext: string) => callGeminiAPI('auditProjectComplianceWithAI', [projectName, projectContext, normativeContext]);
export const analyzeAttendancePatterns = async (projectName: string, attendanceData: string) => callGeminiAPI('analyzeAttendancePatterns', [projectName, attendanceData]);
export const generateSafetyCapsule = async (workerName: string, role: string, context: string): Promise<SafetyCapsuleDto> =>
  normalizeSafetyCapsule(await callGeminiAPI('generateSafetyCapsule', [workerName, role, context]));
export const suggestRisksWithAI = async (industry: string, context: string) => callGeminiAPI('suggestRisksWithAI', [industry, context]);
export const suggestNormativesWithAI = async (industry: string) => callGeminiAPI('suggestNormativesWithAI', [industry]);
export const syncNodeToNetwork = async (nodeData: any) => {
  const authorUid = auth.currentUser?.uid || 'anonymous';
  return callGeminiAPI('syncNodeToNetwork', [nodeData, authorUid]);
};
export const syncBatchToNetwork = async (operations: any[]) => {
  const authorUid = auth.currentUser?.uid || 'anonymous';
  return callGeminiAPI('syncBatchToNetwork', [operations, authorUid]);
};
export const generateCompensatoryExercises = async (fatigue: number, posture: number, attention: number) => callGeminiAPI('generateCompensatoryExercises', [fatigue, posture, attention]);
export const analyzeBioImage = async (base64Image: string) => callGeminiAPI('analyzeBioImage', [base64Image]);
export const generatePredictiveForecast = async (projectName: string, context: string, weatherContext?: string): Promise<PredictiveForecastDto> =>
  normalizePredictiveForecast(await callGeminiAPI('generatePredictiveForecast', [projectName, context, weatherContext]));
export const generateOperationalTasks = async (normativeTitle: string, normativeDescription: string): Promise<string[]> => callGeminiAPI('generateOperationalTasks', [normativeTitle, normativeDescription]);
export const generateEmergencyPlanJSON = async (scenario: string, description: string, normative: string, industry?: string) => callGeminiAPI('generateEmergencyPlanJSON', [scenario, description, normative, industry]);
export const forecastSafetyEvents = async (nodesContext: string, historicalData?: string): Promise<SafetyForecastDto> =>
  normalizeSafetyForecast(await callGeminiAPI('forecastSafetyEvents', [nodesContext, historicalData]));
export const analyzeRiskNetwork = async (nodesContext: string) => callGeminiAPI('analyzeRiskNetwork', [nodesContext]);
export const predictAccidents = async (nodesContext: string, telemetryContext: string): Promise<AccidentPredictionsDto> =>
  normalizeAccidentPredictions(await callGeminiAPI('predictAccidents', [nodesContext, telemetryContext]));
export const analyzeSiteMapDensity = async (nodesContext: string, workersContext: string, assetsContext: string): Promise<SiteMapDensityDto> =>
  normalizeSiteMapDensity(await callGeminiAPI('analyzeSiteMapDensity', [nodesContext, workersContext, assetsContext]));
export const generateTrainingQuiz = async (topic: string, description: string) => callGeminiAPI('generateTrainingQuiz', [topic, description]);
export const validateRiskImageClick = async (imageBase64: string, x: number, y: number, width: number, height: number, gameContext: string = '') => callGeminiAPI('validateRiskImageClick', [imageBase64, x, y, width, height, gameContext]);
export const calculateDynamicEvacuationRoute = async (activeEmergencies: any[], workers: any[], machinery: any[], userBlockedAreas: string[] = [], originCoords?: { lat: number; lng: number }) => callGeminiAPI('calculateDynamicEvacuationRoute', [activeEmergencies, workers, machinery, userBlockedAreas, originCoords]);
export const processAudioWithAI = async (base64Audio: string) => callGeminiAPI('processAudioWithAI', [base64Audio]);
export const analyzeVisionImage = async (base64Image: string) => callGeminiAPI('analyzeVisionImage', [base64Image]);
export const verifyEPPWithAI = async (base64Image: string, workerName: string, requiredEPP: string[]) => callGeminiAPI('verifyEPPWithAI', [base64Image, workerName, requiredEPP]);
export const analyzeRiskNetworkHealth = async (nodes: any[]) => callGeminiAPI('analyzeRiskNetworkHealth', [nodes]);
export const analyzeFeedPostForRiskNetwork = async (content: string, imageBase64: string | null, userName: string) => callGeminiAPI('analyzeFeedPostForRiskNetwork', [content, imageBase64, userName]);
export const analyzePsychosocialRisks = async (surveyResults: any[], organizationalContext: string) => callGeminiAPI('analyzePsychosocialRisks', [surveyResults, organizationalContext]);
export const auditLegalGap = async (companyProcedures: any[], applicableNormatives: any[]) => callGeminiAPI('auditLegalGap', [companyProcedures, applicableNormatives]);
export const evaluateNormativeImpact = async (newNormativeText: string, currentOperations: any[]) => callGeminiAPI('evaluateNormativeImpact', [newNormativeText, currentOperations]);
export const analyzeChemicalRisk = async (sdsText: string, storageConditions: string) => callGeminiAPI('analyzeChemicalRisk', [sdsText, storageConditions]);
export const suggestChemicalSubstitution = async (currentChemical: string, purpose: string) => callGeminiAPI('suggestChemicalSubstitution', [currentChemical, purpose]);
export const generateStressPreventionTips = async (role: string, criticalRisks: string[]) => callGeminiAPI('generateStressPreventionTips', [role, criticalRisks]);
export const generateShiftHandoverInsights = async (previousShiftEvents: any[], currentRisks: any[]) => callGeminiAPI('generateShiftHandoverInsights', [previousShiftEvents, currentRisks]);
export const analyzeShiftFatiguePatterns = async (attendanceData: any[]) => callGeminiAPI('analyzeShiftFatiguePatterns', [attendanceData]);
export const generateCustomSafetyTraining = async (gapDescription: string, audienceProfile: string, industry: string) => callGeminiAPI('generateCustomSafetyTraining', [gapDescription, audienceProfile, industry]);
export const optimizePPEInventory = async (currentStock: any[], consumptionHistory: any[], headcountByRisk: any) => callGeminiAPI('optimizePPEInventory', [currentStock, consumptionHistory, headcountByRisk]);
export const calculateStructuralLoad = async (element: string, specs: string) => callGeminiAPI('calculateStructuralLoad', [element, specs]);
export const designHazmatStorage = async (storageType: string, volume: number, materialClass: string) => callGeminiAPI('designHazmatStorage', [storageType, volume, materialClass]);
export const evaluateMinsalCompliance = async (protocolTitle: string, context: string, industry?: string) => callGeminiAPI('evaluateMinsalCompliance', [protocolTitle, context, industry]);
export const generateModuleRecommendations = async (moduleName: string, industry: string, networkContext: string) => callGeminiAPI('generateModuleRecommendations', [moduleName, industry, networkContext]);
export const generateExecutiveSummary = async (stats: any, nodes: any[]) => callGeminiAPI('generateExecutiveSummary', [stats, nodes]);
export const analyzeFaenaRiskWithAI = async (industry: string, context: string, envContext: string) => callGeminiAPI('analyzeFaenaRiskWithAI', [industry, context, envContext]);
export const extractAcademicSummary = async (text: string) => callGeminiAPI('extractAcademicSummary', [text]);
export const calculateComplianceSummary = async (projectId: string, nodes: any[]) => callGeminiAPI('calculateComplianceSummary', [projectId, nodes]);
export const processGlobalSafetyAudit = async (projectId: string, projectData: any) => callGeminiAPI('processGlobalSafetyAudit', [projectId, projectData]);
export const calculatePreventionROI = async (projectData: any) => callGeminiAPI('calculatePreventionROI', [projectData]);
export const generateSusesoFormMetadata = async (incident: any, projectContext: any) => callGeminiAPI('generateSusesoFormMetadata', [incident, projectContext]);
export const predictEPPReplacement = async (eppItem: any, usageData: any) => callGeminiAPI('predictEPPReplacement', [eppItem, usageData]);
export const auditEPPCompliance = async (workerId: string, assignedEPP: any[], requiredEPP: any[]) => callGeminiAPI('auditEPPCompliance', [workerId, assignedEPP, requiredEPP]);
export const suggestMeetingAgenda = async (projectRisks: any[], pendingAgreements: any[]) => callGeminiAPI('suggestMeetingAgenda', [projectRisks, pendingAgreements]);
export const summarizeAgreements = async (rawMeetingNotes: string) => callGeminiAPI('summarizeAgreements', [rawMeetingNotes]);
export const mapRisksToSurveillance = async (risks: any[]) => callGeminiAPI('mapRisksToSurveillance', [risks]);
export const analyzeHealthPatterns = async (medicalRecords: any[]) => callGeminiAPI('analyzeHealthPatterns', [medicalRecords]);
// ADR 0012 — analyzeMedicalInjury / differentialDiagnosis / checkDrugInteractions
// removed: diagnostic Gemini actions, already de-whitelisted, and their UIs were
// reconverted to non-diagnostic tools (#674/#676/#677). Only the educational
// anatomical illustration remains.
export const generateMedicalIllustration = async (regions: { id: string; label: string; severity: string | null }[], specialistContext?: string) => callGeminiAPI('generateMedicalIllustration', [regions, specialistContext]);
export const analyzeRiskCorrelations = async (nodes: any[], events: any[]) => callGeminiAPI('analyzeRiskCorrelations', [nodes, events]);
export const downloadSpecificNormative = async (normativeId: string, force: boolean = false) => callGeminiAPI('downloadSpecificNormative', [normativeId, force]);
export const searchRelevantContext = async (query: string) => callGeminiAPI('searchRelevantContext', [query]);
export const getNutritionSuggestion = async (mood: number, role?: string, taskContext?: string) => callGeminiAPI('getNutritionSuggestion', [mood, role, taskContext]);
export const scanLegalUpdates = async (normativeTitle: string, normativeText: string, modulesSummary: string) => callGeminiAPI('scanLegalUpdates', [normativeTitle, normativeText, modulesSummary]);
