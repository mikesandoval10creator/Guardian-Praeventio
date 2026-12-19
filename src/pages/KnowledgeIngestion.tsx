import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { motion } from 'framer-motion';
import {
  Brain,
  Upload,
  FileText,
  CheckCircle2,
  Loader2,
  Sparkles,
  Database,
  AlertTriangle,
  WifiOff,
  ShieldAlert,
  XCircle,
  Check,
} from 'lucide-react';
import { useRiskEngine } from '../hooks/useRiskEngine';
import { processDocumentToNodes, processDocumentToNodesDetailed } from '../services/geminiService';
import type { DocumentChunkError, DocumentIngestionResult } from '../services/gemini/operations';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { useFirebase } from '../contexts/FirebaseContext';
import {
  INGESTION_PROMPT_VERSION,
  canPromoteNormativeNode,
  sanitizeUntrustedDocumentText,
  validateIngestedNodeDto,
  type IngestedNodeDraft,
} from '../services/knowledge/ingestionReview';

import { NodeType } from '../types';
import { logger } from '../utils/logger';
import { useToast } from '../hooks/useToast';
import { ToastContainer } from '../components/shared/ToastContainer';
import { useProject } from '../contexts/ProjectContext';

export function KnowledgeIngestion() {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const [sourceName, setSourceName] = useState('texto-manual');
  const [retentionConsent, setRetentionConsent] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [drafts, setDrafts] = useState<IngestedNodeDraft[]>([]);
  const [failedChunks, setFailedChunks] = useState<DocumentChunkError[]>([]);
  const [lastProvenance, setLastProvenance] = useState<{
    sourceName: string;
    sourceHash: string;
    sourceExcerpt: string;
    promptVersion: string;
  } | null>(null);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [result, setResult] = useState<{
    success: boolean;
    partial?: boolean;
    nodesAdded: number;
    message: string;
  } | null>(null);
  const { addNode } = useRiskEngine();
  const isOnline = useOnlineStatus();
  const { toasts, show: showToast, dismiss } = useToast();
  const { selectedProject } = useProject();
  const { user, userRole, isAdmin } = useFirebase();
  const canPromote = canPromoteNormativeNode(userRole, isAdmin);

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsUploading(true);
    setSourceName(file.name);
    const reader = new FileReader();
    reader.onload = (event) => {
      const content = event.target?.result as string;
      setText(prev => prev + (prev ? '\n\n' : '') + content);
      setIsUploading(false);
    };
    reader.onerror = () => {
      setIsUploading(false);
      showToast('Error al leer el archivo', 'error');
    };
    reader.readAsText(file);
  };

  const normalizeIngestionResult = (raw: unknown): DocumentIngestionResult => {
    if (Array.isArray(raw)) {
      return {
        status: 'complete',
        nodes: raw,
        totalChunks: 1,
        succeededChunks: 1,
        failedChunks: [],
      };
    }
    if (raw && typeof raw === 'object' && 'status' in raw && 'nodes' in raw) {
      return raw as DocumentIngestionResult;
    }
    return {
      status: 'failed',
      nodes: [],
      totalChunks: 1,
      succeededChunks: 0,
      failedChunks: [],
    };
  };

  const handleProcess = async () => {
    if (!text.trim() || !isOnline || !selectedProject || !retentionConsent || isProcessing) return;

    const processedText = text;
    setIsProcessing(true);
    setResult(null);
    setFailedChunks([]);

    try {
      const { sanitizedText, sourceHash, sourceExcerpt } =
        sanitizeUntrustedDocumentText(processedText);
      const rawRes: unknown =
        typeof processDocumentToNodesDetailed === 'function'
          ? await processDocumentToNodesDetailed(sanitizedText)
          : await processDocumentToNodes(sanitizedText);
      const ingestion = normalizeIngestionResult(rawRes);
      const provenance = {
        sourceName,
        sourceHash,
        sourceExcerpt,
        promptVersion: INGESTION_PROMPT_VERSION,
      };
      setLastProvenance(provenance);
      const validDrafts = ingestion.nodes
        .map((node: unknown, idx: number) => validateIngestedNodeDto(node, provenance, idx))
        .filter((d: IngestedNodeDraft | null): d is IngestedNodeDraft => d !== null);

      setDrafts(validDrafts);
      setFailedChunks(ingestion.failedChunks);

      if (ingestion.status === 'failed') {
        setResult({
          success: false,
          nodesAdded: 0,
          message: `Error: fallaron ${ingestion.failedChunks.length || ingestion.totalChunks} de ${ingestion.totalChunks} fragmentos. El texto fuente se conservó para reintentar.`,
        });
        return;
      }

      if (ingestion.status === 'partial') {
        setResult({
          success: false,
          partial: true,
          nodesAdded: 0,
          message: `Procesamiento parcial: se extrajeron ${validDrafts.length} borradores, pero fallaron ${ingestion.failedChunks.length} de ${ingestion.totalChunks} fragmentos. El texto fuente se conservó.`,
        });
        return;
      }

      if (validDrafts.length === 0) {
        setResult({
          success: false,
          nodesAdded: 0,
          message: 'No se obtuvieron nodos válidos tras la validación de seguridad. El texto fuente se conservó.',
        });
        return;
      }

      setResult({
        success: true,
        nodesAdded: 0,
        message: `Se extrajeron ${validDrafts.length} borradores para revisión humana. Ningún nodo entra al grafo sin aprobación.`,
      });
      // Retention minimization: clear raw source text only on complete extraction of valid drafts,
      // and never wipe concurrent edits made after capture.
      setText((curr) => (curr === processedText ? '' : curr));
    } catch (error) {
      logger.error('Error processing document:', error);
      setResult({
        success: false,
        nodesAdded: 0,
        message: 'Hubo un error al procesar el documento. El texto fuente se conservó para reintentar.',
      });
    } finally {
      setIsProcessing(false);
    }
  };

  const handleRetryFailedChunks = async () => {
    if (failedChunks.length === 0 || isProcessing || !isOnline || !lastProvenance) return;
    setIsProcessing(true);
    try {
      const overrides = failedChunks.map((c) => ({
        chunkIndex: c.chunkIndex,
        chunkText: c.chunkText,
      }));
      const rawRes: unknown =
        typeof processDocumentToNodesDetailed === 'function'
          ? await processDocumentToNodesDetailed('', overrides)
          : await processDocumentToNodes(overrides.map((c) => c.chunkText).join('\n\n'));
      const retryResult = normalizeIngestionResult(rawRes);
      const baseIndex = drafts.length;
      const newDrafts = retryResult.nodes
        .map((node: unknown, idx: number) =>
          validateIngestedNodeDto(node, lastProvenance, baseIndex + idx),
        )
        .filter((d: IngestedNodeDraft | null): d is IngestedNodeDraft => d !== null);

      const mergedDrafts = [...drafts, ...newDrafts];
      setDrafts(mergedDrafts);
      setFailedChunks(retryResult.failedChunks);

      if (retryResult.failedChunks.length === 0 && mergedDrafts.length > 0) {
        setResult({
          success: true,
          nodesAdded: 0,
          message: `Reintento completado: ${mergedDrafts.length} borradores listos para revisión humana.`,
        });
        setText('');
      } else {
        setResult({
          success: false,
          partial: mergedDrafts.length > 0,
          nodesAdded: 0,
          message: `Persisten ${retryResult.failedChunks.length} fragmentos con error. El texto fuente se conservó.`,
        });
      }
    } catch (error) {
      logger.error('Error retrying failed chunks:', error);
      setResult({
        success: false,
        partial: drafts.length > 0,
        nodesAdded: 0,
        message: 'Falló el reintento de fragmentos. El texto fuente se conservó.',
      });
    } finally {
      setIsProcessing(false);
    }
  };

  const handleUpdateDraft = (
    draftId: string,
    patch: Partial<Pick<IngestedNodeDraft, 'title' | 'content' | 'tags'>>,
  ) => {
    setDrafts((prev) =>
      prev.map((d) => (d.draftId === draftId ? { ...d, ...patch } : d)),
    );
  };

  const handleRejectDraft = (draftId: string) => {
    setDrafts((prev) => prev.filter((d) => d.draftId !== draftId));
  };

  const handleApproveDraft = async (draft: IngestedNodeDraft) => {
    if (!selectedProject || !canPromote) return;
    const revalidated = validateIngestedNodeDto(
      { title: draft.title, content: draft.content, tags: draft.tags },
      draft.provenance,
    );
    if (!revalidated) {
      showToast('El borrador contiene datos inválidos o no permitidos.', 'error');
      return;
    }
    setPromotingId(draft.draftId);
    try {
      await addNode({
        title: revalidated.title,
        description: revalidated.content,
        type: NodeType.NORMATIVE,
        tags: ['master-node', 'manual-prevencion', ...revalidated.tags],
        metadata: {
          source: 'manual-ingestion',
          isMasterNode: true,
          scope: 'project-approved',
          reviewStatus: 'approved',
          approvedBy: user?.uid ?? 'curator',
          approvedAt: new Date().toISOString(),
          sourceName: draft.provenance.sourceName,
          sourceHash: draft.provenance.sourceHash,
          sourceExcerpt: draft.provenance.sourceExcerpt,
          promptVersion: draft.provenance.promptVersion,
        },
        projectId: selectedProject.id,
        connections: [],
      });
      setDrafts((prev) => prev.filter((d) => d.draftId !== draft.draftId));
      setResult((prev) => ({
        success: true,
        nodesAdded: (prev?.nodesAdded ?? 0) + 1,
        message: `Nodo "${revalidated.title}" aprobado y promovido con procedencia verificada.`,
      }));
    } catch (error) {
      logger.error('Error promoting reviewed draft:', error);
      showToast('No se pudo promover el nodo aprobado.', 'error');
    } finally {
      setPromotingId(null);
    }
  };

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-5xl mx-auto space-y-6 sm:space-y-8">
      <header className="flex flex-col md:flex-row md:items-end justify-between gap-4 sm:gap-6">
        <div className="space-y-1 sm:space-y-2">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 sm:w-10 sm:h-10 rounded-xl bg-emerald-500/10 flex items-center justify-center text-emerald-500 border border-emerald-500/20 shrink-0">
              <Brain className="w-4 h-4 sm:w-5 sm:h-5" />
            </div>
            <h1 className="text-2xl sm:text-3xl md:text-4xl font-black text-primary-token uppercase tracking-tighter leading-tight">{t('knowledgeIngestion.title', 'Entrenamiento IA')}</h1>
          </div>
          <p className="text-muted-token font-medium text-[10px] sm:text-sm md:text-base">{t('knowledgeIngestion.subtitle', 'Ingesta de Conocimiento y Creación de Nodos Maestros')}</p>
        </div>
      </header>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 space-y-4">
          <div className="bg-surface border border-default-token rounded-2xl p-6 shadow-xl">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-bold text-primary-token flex items-center gap-2">
                <FileText className="w-5 h-5 text-emerald-500" />
                {t('knowledgeIngestion.manualSection', 'Manual de Prevención / Normativa')}
              </h2>
              <span className="text-[10px] font-black text-emerald-500 uppercase tracking-widest bg-emerald-500/10 px-2 py-1 rounded">RAG System</span>
            </div>
            
            <p className="text-sm text-secondary-token mb-6">
              Pega aquí el texto de tu manual, protocolo o normativa. El Guardián analizará el contenido, extraerá los conceptos clave y los convertirá en <strong>Nodos Maestros</strong> dentro de la Red Neuronal para usarlos en futuras predicciones y respuestas.
            </p>

            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              disabled={isProcessing || isUploading}
              placeholder="Ej: PROCEDIMIENTO DE TRABAJO SEGURO EN ALTURA. 1. Objetivo: Establecer las normas... 2. Alcance... 3. Responsabilidades..."
              className="w-full h-64 bg-elevated border border-default-token rounded-xl p-4 text-sm text-primary-token placeholder:text-zinc-400 dark:placeholder:text-zinc-700 focus:outline-none focus:ring-2 focus:ring-emerald-500/50 transition-all resize-none mb-4 disabled:opacity-60 disabled:cursor-not-allowed"
            />

            <label className="flex items-start gap-2.5 text-xs text-secondary-token mb-4 cursor-pointer">
              <input
                type="checkbox"
                checked={retentionConsent}
                disabled={isProcessing}
                onChange={(e) => setRetentionConsent(e.target.checked)}
                data-testid="ingestion-retention-consent"
                className="mt-0.5 rounded border-default-token"
              />
              <span>
                Confirmo que el texto fuente es apto para análisis IA; no se almacenará el documento completo, solo los nodos aprobados con su hash SHA-256 y extracto de procedencia.
              </span>
            </label>

            <div className="flex items-center justify-between">
              <div className="text-[10px] font-bold text-muted-token uppercase tracking-widest">
                {text.length} caracteres
              </div>
              <div className="flex items-center gap-3">
                <label className="cursor-pointer flex items-center gap-2 px-3 py-2 bg-elevated hover:bg-zinc-200 dark:hover:bg-zinc-700 text-secondary-token rounded-xl text-[10px] font-black uppercase tracking-widest transition-all">
                  {isUploading ? <Loader2 className="w-3 h-3 animate-spin" /> : <Upload className="w-3 h-3" />}
                  {isUploading ? t('knowledgeIngestion.uploading', 'Cargando...') : t('knowledgeIngestion.uploadFile', 'Cargar Archivo (TXT)')}
                  <input 
                    type="file" 
                    accept=".txt,.md,.json" 
                    className="hidden" 
                    onChange={handleFileUpload}
                    disabled={isUploading || isProcessing}
                  />
                </label>
                <button
                  onClick={handleProcess}
                  disabled={!text.trim() || !retentionConsent || isProcessing || !isOnline}
                  className={`flex items-center gap-2 px-6 py-2.5 rounded-xl font-bold text-sm transition-all ${
                    !isOnline 
                      ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-400 dark:text-zinc-500 cursor-not-allowed'
                      : 'bg-emerald-500 hover:bg-emerald-600 text-white disabled:opacity-50 disabled:cursor-not-allowed'
                  }`}
                >
                  {!isOnline ? (
                    <>
                      <WifiOff className="w-4 h-4" />
                      {t('knowledgeIngestion.requiresConnection', 'Requiere Conexión')}
                    </>
                  ) : isProcessing ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      {t('knowledgeIngestion.processing', 'Procesando...')}
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-4 h-4" />
                      {t('knowledgeIngestion.assimilate', 'Asimilar Conocimiento')}
                    </>
                  )}
                </button>
              </div>
            </div>

            {result && (
              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                className={`mt-6 p-4 rounded-xl border flex items-start gap-3 ${
                  result.success 
                    ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/20 text-emerald-600 dark:text-emerald-400' 
                    : 'bg-rose-50 dark:bg-rose-500/10 border-rose-200 dark:border-rose-500/20 text-rose-600 dark:text-rose-400'
                }`}
              >
                {result.success ? <CheckCircle2 className="w-5 h-5 shrink-0" /> : <AlertTriangle className="w-5 h-5 shrink-0" />}
                <div>
                  <h4 className="text-sm font-bold mb-1">
                    {result.success
                      ? 'Revisión de Conocimiento'
                      : result.partial
                        ? 'Procesamiento Parcial'
                        : 'Error de Procesamiento'}
                  </h4>
                  <p className="text-xs opacity-80">{result.message}</p>
                  {failedChunks.length > 0 && (
                    <button
                      type="button"
                      data-testid="retry-failed-chunks"
                      onClick={handleRetryFailedChunks}
                      disabled={isProcessing || !isOnline}
                      className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-white text-xs font-bold disabled:opacity-50"
                    >
                      Reintentar {failedChunks.length} fragmento(s) fallido(s)
                    </button>
                  )}
                </div>
              </motion.div>
            )}

            {drafts.length > 0 && (
              <div className="mt-6 space-y-4" data-testid="ingestion-drafts-panel">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-primary-token">
                    Borradores pendientes de revisión ({drafts.length})
                  </h3>
                  {!canPromote && (
                    <span
                      data-testid="curator-role-warning"
                      className="inline-flex items-center gap-1.5 text-xs text-amber-600 dark:text-amber-400 font-medium"
                    >
                      <ShieldAlert className="w-4 h-4" />
                      Solo un rol supervisor, prevencionista o curador puede promover Nodos Maestros.
                    </span>
                  )}
                </div>

                {drafts.map((draft) => (
                  <div
                    key={draft.draftId}
                    data-testid={`draft-card-${draft.draftId}`}
                    className="p-4 rounded-xl border border-default-token bg-elevated space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-token">
                      <span>
                        Origen: <strong>{draft.provenance.sourceName}</strong> · Hash:{' '}
                        <code>{draft.provenance.sourceHash.slice(0, 12)}</code> ·{' '}
                        {draft.provenance.promptVersion}
                      </span>
                    </div>
                    <p className="text-xs text-secondary-token italic bg-surface/60 p-2 rounded border border-default-token">
                      “{draft.provenance.sourceExcerpt}”
                    </p>
                    <input
                      type="text"
                      value={draft.title}
                      onChange={(e) =>
                        handleUpdateDraft(draft.draftId, { title: e.target.value })
                      }
                      aria-label="Título del nodo borrador"
                      className="w-full px-3 py-1.5 rounded-lg border border-default-token bg-surface text-sm font-semibold text-primary-token"
                    />
                    <textarea
                      value={draft.content}
                      onChange={(e) =>
                        handleUpdateDraft(draft.draftId, { content: e.target.value })
                      }
                      aria-label="Contenido del nodo borrador"
                      rows={3}
                      className="w-full px-3 py-1.5 rounded-lg border border-default-token bg-surface text-xs text-primary-token"
                    />
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => handleRejectDraft(draft.draftId)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-default-token text-secondary-token hover:bg-rose-500/10 hover:text-rose-500"
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        Rechazar
                      </button>
                      <button
                        type="button"
                        disabled={!canPromote || promotingId === draft.draftId}
                        onClick={() => handleApproveDraft(draft)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        <Check className="w-3.5 h-3.5" />
                        Aprobar y promover
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="space-y-6">
          <div className="bg-surface border border-default-token rounded-2xl p-6 shadow-xl">
            <h3 className="text-sm font-bold text-primary-token mb-4 flex items-center gap-2">
              <Database className="w-4 h-4 text-blue-500" />
              ¿Cómo funciona?
            </h3>
            <ul className="space-y-4 text-xs text-secondary-token">
              <li className="flex gap-3">
                <div className="w-6 h-6 rounded-full bg-elevated flex items-center justify-center shrink-0 text-primary-token font-bold">1</div>
                <p><strong>Ingesta:</strong> La IA lee tu documento y comprende el contexto general y las reglas específicas.</p>
              </li>
              <li className="flex gap-3">
                <div className="w-6 h-6 rounded-full bg-elevated flex items-center justify-center shrink-0 text-primary-token font-bold">2</div>
                <p><strong>Fragmentación:</strong> Divide el texto en "Nodos Maestros" (ej. Protocolo de Viento, Uso de Arnés).</p>
              </li>
              <li className="flex gap-3">
                <div className="w-6 h-6 rounded-full bg-elevated flex items-center justify-center shrink-0 text-primary-token font-bold">3</div>
                <p><strong>Asimilación:</strong> Los nodos se guardan en la Red Neuronal Global, disponibles para todos los proyectos.</p>
              </li>
              <li className="flex gap-3">
                <div className="w-6 h-6 rounded-full bg-emerald-100 dark:bg-emerald-500/20 flex items-center justify-center shrink-0 text-emerald-600 dark:text-emerald-500 font-bold">4</div>
                <p className="text-emerald-700 dark:text-emerald-400"><strong>Aplicación:</strong> El Guardián usará estas reglas como base inquebrantable para responder dudas y generar PTS.</p>
              </li>
            </ul>
          </div>
        </div>
      </div>
      <ToastContainer toasts={toasts} onDismiss={dismiss} />
    </div>
  );
}
