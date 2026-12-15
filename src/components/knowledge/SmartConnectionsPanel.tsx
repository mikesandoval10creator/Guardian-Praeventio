import React, { useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Sparkles,
  X,
  Link,
  BookOpen,
  Building2,
  Shield,
  GraduationCap,
  Scale,
  CheckCircle2,
  AlertTriangle,
  Info,
  ArrowLeft,
  Loader2,
  type LucideProps,
} from 'lucide-react';
import { useZettelkastenIntelligence } from '../../hooks/useZettelkastenIntelligence';
import type { SmartAction, URLContext } from '../../hooks/useZettelkastenIntelligence';
import { useUniversalKnowledge } from '../../contexts/UniversalKnowledgeContext';
import { NodeType } from '../../types';
import type { ProposedMutation } from '../../services/zettelkasten/smartActions';
import { logger } from '../../utils/logger';

// ---------------------------------------------------------------------------
// Icon map — string names → Lucide components
// ---------------------------------------------------------------------------

type IconComponent = React.FC<LucideProps>;

const ICON_MAP: Record<string, IconComponent> = {
  Link,
  BookOpen,
  Building2,
  Shield,
  GraduationCap,
  Scale,
  Sparkles,
};

// ---------------------------------------------------------------------------
// Context badge labels
// ---------------------------------------------------------------------------

const CONTEXT_LABELS: Record<URLContext, string> = {
  workers: 'Trabajadores',
  epp: 'EPP',
  risks: 'Riesgos',
  training: 'Capacitación',
  ergonomics: 'Ergonomía',
  medicine: 'Medicina',
  audits: 'Auditorías',
  general: 'General',
};

// ---------------------------------------------------------------------------
// Priority helpers
// ---------------------------------------------------------------------------

const PRIORITY_DOT: Record<SmartAction['priority'], string> = {
  high: 'bg-red-400',
  medium: 'bg-yellow-400',
  low: 'bg-green-400',
};

// ---------------------------------------------------------------------------
// Proposed mutation helpers
// ---------------------------------------------------------------------------

const NODE_KIND_TO_TYPE: Record<string, NodeType> = {
  worker: NodeType.WORKER,
  machine: NodeType.MACHINE,
  risk: NodeType.RISK,
  normative: NodeType.NORMATIVE,
  epp: NodeType.EPP,
  inspection: NodeType.INSPECTION,
  incident: NodeType.INCIDENT,
  task: NodeType.TASK,
  document: NodeType.DOCUMENT,
  finding: NodeType.FINDING,
  project: NodeType.PROJECT,
  control: NodeType.CONTROL,
  training: NodeType.TRAINING,
  lesson_learned: NodeType.LESSON_LEARNED,
  best_practice: NodeType.BEST_PRACTICE,
};

function resolveNodeType(nodeKind?: string): NodeType {
  if (!nodeKind) return NodeType.RISK;
  const normalized = nodeKind.trim().toLowerCase();
  if (NODE_KIND_TO_TYPE[normalized]) return NODE_KIND_TO_TYPE[normalized];
  const enumMatch = Object.values(NodeType).find(
    (value) => value.toLowerCase() === normalized,
  );
  return enumMatch ?? NodeType.RISK;
}

function isGraphExecutableMutation(mutation: ProposedMutation): boolean {
  return mutation.operation === 'create_node' || mutation.operation === 'create_edge';
}

const SYMBOLIC_NODE_DESCRIPTORS: Record<string, { type: NodeType; title: string }> = {
  ley_16744: { type: NodeType.NORMATIVE, title: 'Ley 16.744' },
  ds_44_2024: { type: NodeType.NORMATIVE, title: 'DS 44/2024' },
  ds_594: { type: NodeType.NORMATIVE, title: 'DS 594' },
  induccion_general_riesgos: { type: NodeType.TRAINING, title: 'Inducción general de riesgos' },
  uso_correcto_epp: { type: NodeType.TRAINING, title: 'Uso correcto de EPP' },
  emergencias_evacuacion: { type: NodeType.TRAINING, title: 'Emergencias y evacuación' },
  primeros_auxilios_basicos: { type: NodeType.TRAINING, title: 'Primeros auxilios básicos' },
  helmet: { type: NodeType.EPP, title: 'Casco de seguridad' },
  boots: { type: NodeType.EPP, title: 'Calzado de seguridad' },
  gloves: { type: NodeType.EPP, title: 'Guantes de seguridad' },
  glasses: { type: NodeType.EPP, title: 'Lentes de seguridad' },
  vest: { type: NodeType.EPP, title: 'Chaleco reflectante' },
  helmet_dielectric: { type: NodeType.EPP, title: 'Casco dieléctrico' },
  gloves_dielectric: { type: NodeType.EPP, title: 'Guantes dieléctricos' },
  boots_dielectric: { type: NodeType.EPP, title: 'Calzado dieléctrico' },
  helmet_welding: { type: NodeType.EPP, title: 'Careta de soldar' },
  gloves_leather: { type: NodeType.EPP, title: 'Guantes de cuero' },
  apron_leather: { type: NodeType.EPP, title: 'Coleto de cuero' },
  vest_reflective: { type: NodeType.EPP, title: 'Chaleco reflectante' },
  seatbelt: { type: NodeType.EPP, title: 'Cinturón de seguridad' },
  gloves_nitrile: { type: NodeType.EPP, title: 'Guantes de nitrilo' },
  mask_n95: { type: NodeType.EPP, title: 'Mascarilla N95' },
};

function inferEndpointDescriptor(
  rawRef: string,
  role: 'from' | 'to',
  mutation: ProposedMutation,
  action: SmartAction,
): { type: NodeType; title: string } {
  const known = SYMBOLIC_NODE_DESCRIPTORS[rawRef];
  if (known) return known;

  if (action.id.startsWith('epp-conn-')) {
    return role === 'from'
      ? { type: NodeType.WORKER, title: `Trabajador (${rawRef})` }
      : { type: NodeType.EPP, title: rawRef.replaceAll('_', ' ') };
  }
  if (action.id.startsWith('training-')) {
    return role === 'from'
      ? { type: NodeType.WORKER, title: `Trabajador (${rawRef})` }
      : { type: NodeType.TRAINING, title: rawRef.replaceAll('_', ' ') };
  }
  if (action.id.startsWith('norm-')) {
    return role === 'from'
      ? { type: NodeType.NORMATIVE, title: rawRef.replaceAll('_', ' ') }
      : { type: NodeType.PROJECT, title: `Proyecto (${rawRef})` };
  }
  if (action.id.startsWith('risk-epp-')) {
    return role === 'from'
      ? { type: NodeType.RISK, title: action.label }
      : { type: NodeType.EPP, title: rawRef };
  }
  if (mutation.edgeKind === 'regulates' && role === 'from') {
    return { type: NodeType.NORMATIVE, title: rawRef.replaceAll('_', ' ') };
  }
  return { type: NodeType.FINDING, title: rawRef.replaceAll('_', ' ') };
}

function descriptorKey(type: NodeType, title: string): string {
  return `${type}::${title.trim().toLowerCase()}`;
}

function formatMutationSummary(mutation: ProposedMutation): string {
  if (mutation.operation === 'create_node') {
    const title =
      typeof mutation.payload?.title === 'string' && mutation.payload.title.trim().length > 0
        ? mutation.payload.title.trim()
        : mutation.nodeId ?? mutation.nodeKind ?? 'Nuevo nodo';
    return `Crear nodo: ${title}`;
  }
  if (mutation.operation === 'create_edge') {
    const from = mutation.edgeFromId ?? '?';
    const to = mutation.edgeToId ?? '?';
    return mutation.edgeKind
      ? `Conectar ${from} → ${to} (${mutation.edgeKind})`
      : `Conectar ${from} → ${to}`;
  }
  return `Revisión manual sugerida en ${mutation.nodeId ?? 'proyecto'}`;
}

interface PanelFeedback {
  tone: 'success' | 'warning' | 'error' | 'info';
  message: string;
}

const FEEDBACK_STYLES: Record<PanelFeedback['tone'], string> = {
  success: 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200',
  warning: 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800/60 text-amber-800 dark:text-amber-200',
  error: 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800/60 text-red-800 dark:text-red-200',
  info: 'bg-zinc-100 dark:bg-zinc-800/70 border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200',
};

// ---------------------------------------------------------------------------
// SmartConnectionsPanel
// ---------------------------------------------------------------------------

export function SmartConnectionsPanel() {
  const { smartActions, currentContext, smartPanelVisible, setSmartPanelVisible } =
    useZettelkastenIntelligence();
  const { nodes, createNode, createEdge } = useUniversalKnowledge();

  const [pendingAction, setPendingAction] = useState<SmartAction | null>(null);
  const [isApplying, setIsApplying] = useState(false);
  const [appliedActionIds, setAppliedActionIds] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<PanelFeedback | null>(null);

  const isVisible = smartPanelVisible && smartActions.length > 0;

  const handleClosePanel = () => {
    setPendingAction(null);
    setFeedback(null);
    setSmartPanelVisible(false);
  };

  const handleSelectAction = (action: SmartAction) => {
    setFeedback(null);
    setPendingAction(action);
  };

  const handleCancelConfirmation = () => {
    if (isApplying) return;
    setPendingAction(null);
    setFeedback(null);
  };

  const handleConfirmAction = async () => {
    if (!pendingAction || isApplying) return;

    const allMutations = pendingAction.proposedMutations ?? [];
    const executableMutations = allMutations.filter(isGraphExecutableMutation);
    const manualOnlyCount = allMutations.length - executableMutations.length;

    if (executableMutations.length === 0) {
      setPendingAction(null);
      setFeedback({
        tone: 'info',
        message: 'Sugerencia informativa revisada. No había mutaciones automáticas pendientes para el grafo.',
      });
      return;
    }

    setIsApplying(true);
    setFeedback(null);

    const resolvedIdMap = new Map<string, string>();
    const resolvedByDescriptor = new Map<string, string>();
    for (const node of nodes) {
      resolvedIdMap.set(node.id, node.id);
      const sourceRef = node.metadata?.sourceRefId;
      if (typeof sourceRef === 'string' && sourceRef.trim().length > 0) {
        resolvedIdMap.set(sourceRef, node.id);
      }
      if (node.type === NodeType.WORKER && typeof node.metadata?.workerId === 'string') {
        const workerRef = node.metadata.workerId.trim();
        if (workerRef.length > 0) resolvedIdMap.set(workerRef, node.id);
      }
      if (node.type === NodeType.PROJECT && typeof node.metadata?.projectId === 'string') {
        const projectRef = node.metadata.projectId.trim();
        if (projectRef.length > 0) resolvedIdMap.set(projectRef, node.id);
      }
      if (node.title.trim().length > 0) {
        const key = descriptorKey(node.type, node.title);
        if (!resolvedByDescriptor.has(key)) {
          resolvedByDescriptor.set(key, node.id);
        }
      }
    }

    const ensureEndpointNodeId = async (
      rawRef: string,
      role: 'from' | 'to',
      mutation: ProposedMutation,
    ): Promise<string> => {
      const existing = resolvedIdMap.get(rawRef);
      if (existing) return existing;

      const descriptor = inferEndpointDescriptor(rawRef, role, mutation, pendingAction);
      const existingByTitle = resolvedByDescriptor.get(
        descriptorKey(descriptor.type, descriptor.title),
      );
      if (existingByTitle) {
        resolvedIdMap.set(rawRef, existingByTitle);
        return existingByTitle;
      }

      const now = new Date().toISOString();
      const createdId = await createNode({
        type: descriptor.type,
        title: descriptor.title,
        description: pendingAction.description,
        tags: ['smart-connection', pendingAction.id],
        metadata: {
          smartActionId: pendingAction.id,
          sourceRefId: rawRef,
        },
        connections: [],
        createdAt: now,
        updatedAt: now,
      });
      resolvedIdMap.set(rawRef, createdId);
      resolvedIdMap.set(createdId, createdId);
      resolvedByDescriptor.set(descriptorKey(descriptor.type, descriptor.title), createdId);
      return createdId;
    };

    let appliedCount = 0;
    let failedCount = 0;

    try {
      for (const mutation of executableMutations) {
        try {
          if (mutation.operation === 'create_node') {
            const payload = mutation.payload ?? {};
            const now = new Date().toISOString();
            const title =
              typeof payload.title === 'string' && payload.title.trim().length > 0
                ? payload.title.trim()
                : mutation.nodeId ?? mutation.nodeKind ?? pendingAction.label;
            const description =
              typeof payload.description === 'string' && payload.description.trim().length > 0
                ? payload.description.trim()
                : pendingAction.description;
            const tags = Array.isArray(payload.tags)
              ? payload.tags.map(String)
              : ['smart-connection', pendingAction.id];
            const connections = Array.isArray(payload.connections)
              ? payload.connections.map(String)
              : [];

            const nodeType = resolveNodeType(mutation.nodeKind);
            const createdId = await createNode({
              type: nodeType,
              title,
              description,
              tags,
              metadata: {
                ...payload,
                smartActionId: pendingAction.id,
                ...(mutation.nodeId ? { sourceRefId: mutation.nodeId } : {}),
              },
              connections,
              createdAt: now,
              updatedAt: now,
            });
            if (mutation.nodeId) {
              resolvedIdMap.set(mutation.nodeId, createdId);
            }
            resolvedIdMap.set(createdId, createdId);
            resolvedByDescriptor.set(descriptorKey(nodeType, title), createdId);
            appliedCount += 1;
          } else if (mutation.operation === 'create_edge') {
            const rawFromId = mutation.edgeFromId?.trim() ?? '';
            const rawToId = mutation.edgeToId?.trim() ?? '';
            if (!rawFromId || !rawToId || rawFromId === rawToId) {
              failedCount += 1;
              continue;
            }

            const fromId = await ensureEndpointNodeId(rawFromId, 'from', mutation);
            const toId = await ensureEndpointNodeId(rawToId, 'to', mutation);
            if (!fromId || !toId || fromId === toId) {
              failedCount += 1;
              continue;
            }

            await createEdge(fromId, toId, mutation.edgeKind);
            appliedCount += 1;
          }
        } catch (err) {
          logger.error('SmartConnectionsPanel: error applying proposed mutation', err);
          failedCount += 1;
        }
      }

      if (failedCount === 0 && appliedCount > 0) {
        const appliedId = pendingAction.id;
        setAppliedActionIds((prev) => (prev.includes(appliedId) ? prev : [...prev, appliedId]));
        setPendingAction(null);
        const changeLabel = appliedCount === 1 ? 'cambio' : 'cambios';
        const manualSuffix =
          manualOnlyCount > 0
            ? ' Las actualizaciones de configuración requieren edición manual.'
            : '';
        setFeedback({
          tone: 'success',
          message: `Sugerencia aplicada al grafo (${appliedCount} ${changeLabel}).${manualSuffix}`,
        });
      } else if (appliedCount > 0) {
        setPendingAction(null);
        setFeedback({
          tone: 'warning',
          message: `Se aplicaron ${appliedCount} cambio(s), pero ${failedCount} no pudieron completarse en el grafo.`,
        });
      } else {
        setFeedback({
          tone: 'error',
          message:
            'No se pudieron aplicar los cambios sugeridos. Verifica que los nodos existan en el proyecto e inténtalo nuevamente.',
        });
      }
    } finally {
      setIsApplying(false);
    }
  };

  const pendingMutations = pendingAction?.proposedMutations ?? [];
  const pendingExecutableMutations = pendingMutations.filter(isGraphExecutableMutation);
  const pendingManualMutations = pendingMutations.filter((m) => !isGraphExecutableMutation(m));

  return (
    <div className="fixed bottom-2 left-2 right-2 sm:left-auto sm:bottom-6 sm:right-6 z-40 flex flex-col items-end gap-2 pointer-events-none">
      {/* ------------------------------------------------------------------ */}
      {/* Expanded card                                                        */}
      {/* ------------------------------------------------------------------ */}
      <AnimatePresence>
        {isVisible && (
          <motion.div
            key="smart-panel"
            data-testid="smart-connections-panel"
            initial={{ opacity: 0, y: 16, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 16, scale: 0.97 }}
            transition={{ duration: 0.22, ease: 'easeOut' }}
            className="pointer-events-auto w-full sm:w-80 max-h-28 sm:max-h-[70vh] overflow-y-auto rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200/50 dark:border-white/10 shadow-2xl p-3 sm:p-4"
          >
            {/* Header */}
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2 min-w-0">
                <Sparkles
                  className="w-4 h-4 shrink-0"
                  style={{ color: '#4db6ac' }}
                />
                <span className="text-[12px] font-bold text-zinc-900 dark:text-white truncate">
                  Conexiones Inteligentes
                </span>
                {/* Context badge */}
                <span
                  className="shrink-0 text-[9px] font-bold uppercase tracking-widest px-1.5 py-0.5 rounded-full border"
                  style={{
                    color: '#2a8a81',
                    borderColor: '#4db6ac55',
                    backgroundColor: '#4db6ac18',
                  }}
                >
                  {CONTEXT_LABELS[currentContext]}
                </span>
              </div>
              <button
                onClick={handleClosePanel}
                className="ml-2 shrink-0 w-6 h-6 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
                aria-label="Cerrar panel"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Feedback banner */}
            {feedback && (
              <div
                role="status"
                className={`mb-3 flex items-start gap-2 rounded-xl border px-3 py-2 text-[10px] leading-snug ${FEEDBACK_STYLES[feedback.tone]}`}
              >
                {feedback.tone === 'success' && <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />}
                {(feedback.tone === 'warning' || feedback.tone === 'error') && (
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                )}
                {feedback.tone === 'info' && <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />}
                <span className="flex-1">{feedback.message}</span>
              </div>
            )}

            {pendingAction ? (
              /* ---------------------------------------------------------------- */
              /* Advisory confirmation view (never auto-applies)                  */
              /* ---------------------------------------------------------------- */
              <div className="flex flex-col gap-2.5" data-testid="smart-action-confirmation">
                <button
                  type="button"
                  onClick={handleCancelConfirmation}
                  disabled={isApplying}
                  className="self-start inline-flex items-center gap-1 text-[10px] font-semibold text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200 disabled:opacity-50"
                >
                  <ArrowLeft className="w-3 h-3" />
                  Volver a sugerencias
                </button>

                <div className="rounded-xl bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200/70 dark:border-white/10 p-3">
                  <div className="flex items-center gap-1.5">
                    <span className={`shrink-0 w-1.5 h-1.5 rounded-full ${PRIORITY_DOT[pendingAction.priority]}`} />
                    <h4 className="text-[11px] font-semibold text-zinc-900 dark:text-zinc-100 leading-tight">
                      {pendingAction.label}
                    </h4>
                  </div>
                  <p className="mt-1 text-[10px] text-zinc-600 dark:text-zinc-300 leading-snug">
                    {pendingAction.description}
                  </p>
                  {pendingAction.rationale && (
                    <p className="mt-1 text-[9px] text-emerald-700 dark:text-emerald-400 leading-snug italic">
                      ⚖ {pendingAction.rationale}
                    </p>
                  )}
                  <p className="mt-2 text-[9px] font-medium text-zinc-500 dark:text-zinc-400">
                    Sugerencia preventiva (no bloqueante). Revisa los cambios antes de aplicar.
                  </p>
                </div>

                {pendingMutations.length > 0 && (
                  <div className="rounded-xl bg-zinc-50/70 dark:bg-zinc-800/40 border border-zinc-200/60 dark:border-white/10 p-2.5">
                    <p className="text-[10px] font-semibold text-zinc-700 dark:text-zinc-200 mb-1.5">
                      Cambios propuestos ({pendingMutations.length}):
                    </p>
                    <ul className="flex flex-col gap-1 max-h-32 overflow-y-auto">
                      {pendingMutations.map((mutation, idx) => (
                        <li
                          key={`${mutation.operation}-${idx}`}
                          className="text-[9px] text-zinc-600 dark:text-zinc-300 leading-snug"
                        >
                          • {formatMutationSummary(mutation)}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {pendingExecutableMutations.length === 0 ? (
                  <div className="flex flex-col gap-2">
                    <p className="text-[10px] text-zinc-600 dark:text-zinc-300 leading-snug">
                      {pendingManualMutations.length > 0
                        ? 'Esta sugerencia requiere ajuste manual en la configuración del proyecto; no aplica cambios automáticos en el grafo.'
                        : 'Esta sugerencia es informativa y no incluye cambios automáticos pendientes para aplicar en el grafo.'}
                    </p>
                    <button
                      type="button"
                      onClick={handleConfirmAction}
                      className="w-full px-3 py-2 rounded-xl text-[11px] font-semibold text-white transition-colors"
                      style={{ backgroundColor: '#2a8a81' }}
                    >
                      Entendido
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleCancelConfirmation}
                      disabled={isApplying}
                      className="flex-1 px-3 py-2 rounded-xl text-[11px] font-semibold border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50 transition-colors"
                    >
                      Cancelar
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleConfirmAction()}
                      disabled={isApplying}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-[11px] font-semibold text-white disabled:opacity-60 transition-colors"
                      style={{ backgroundColor: '#2a8a81' }}
                    >
                      {isApplying && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      {isApplying ? 'Aplicando...' : 'Confirmar y aplicar'}
                    </button>
                  </div>
                )}
              </div>
            ) : (
              /* ---------------------------------------------------------------- */
              /* Action list                                                      */
              /* ---------------------------------------------------------------- */
              <ul className="flex flex-col gap-1.5">
                {smartActions.map((action) => {
                  const Icon: IconComponent = ICON_MAP[action.icon] ?? Shield;
                  const isApplied = appliedActionIds.includes(action.id);
                  return (
                    <li key={action.id}>
                      <button
                        type="button"
                        onClick={() => handleSelectAction(action)}
                        className="w-full flex items-start gap-3 px-3 py-2.5 rounded-xl text-left group
                          bg-zinc-50 dark:bg-zinc-800/60
                          hover:bg-[#4db6ac]/10 dark:hover:bg-[#4db6ac]/15
                          border border-transparent hover:border-[#4db6ac]/30
                          transition-all duration-150"
                      >
                        {/* Icon */}
                        <span
                          className="mt-0.5 shrink-0 w-7 h-7 rounded-lg flex items-center justify-center
                            bg-zinc-200/70 dark:bg-zinc-700/70
                            group-hover:bg-[#4db6ac]/20
                            transition-colors duration-150"
                          style={{ color: '#2a8a81' }}
                        >
                          <Icon className="w-4 h-4" />
                        </span>

                        {/* Text */}
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5">
                            {/* Priority dot */}
                            <span
                              className={`shrink-0 w-1.5 h-1.5 rounded-full ${PRIORITY_DOT[action.priority]}`}
                            />
                            <span className="text-[11px] font-semibold text-zinc-800 dark:text-zinc-100 leading-tight truncate">
                              {action.label}
                            </span>
                            {isApplied && (
                              <span className="ml-auto shrink-0 text-[8px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">
                                Aplicada
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 text-[9px] text-zinc-500 dark:text-zinc-400 leading-snug line-clamp-2">
                            {action.description}
                          </p>
                          {/* Legal citation from detection engine */}
                          {action.rationale && (
                            <p className="mt-0.5 text-[8px] text-emerald-600 dark:text-emerald-400 leading-snug line-clamp-2 italic">
                              ⚖ {action.rationale}
                            </p>
                          )}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* ------------------------------------------------------------------ */}
      {/* Collapsed pill button (always visible when there are actions)        */}
      {/* ------------------------------------------------------------------ */}
      <AnimatePresence>
        {!isVisible && smartActions.length > 0 && (
          <motion.button
            key="smart-pill"
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.9 }}
            transition={{ duration: 0.18, ease: 'easeOut' }}
            onClick={() => setSmartPanelVisible(true)}
            className="pointer-events-auto flex items-center gap-2 px-4 py-2.5 rounded-full shadow-lg border
              bg-white dark:bg-zinc-900
              border-zinc-200/60 dark:border-white/10
              hover:border-[#4db6ac]/50 dark:hover:border-[#4db6ac]/40
              hover:shadow-[0_0_16px_#4db6ac33]
              transition-all duration-200"
            aria-label="Mostrar acciones inteligentes"
          >
            <Sparkles
              className="w-4 h-4 shrink-0"
              style={{ color: '#4db6ac' }}
            />
            {/* Count badge */}
            <span
              className="min-w-[18px] h-[18px] rounded-full flex items-center justify-center text-[9px] font-black text-white px-1"
              style={{ backgroundColor: '#2a8a81' }}
            >
              {smartActions.length}
            </span>
            <span className="text-[11px] font-semibold text-zinc-700 dark:text-zinc-300">
              Detección Legal
            </span>
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  );
}
