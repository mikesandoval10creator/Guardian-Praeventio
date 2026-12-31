import React, { useState, useMemo, lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { motion, AnimatePresence } from 'framer-motion';
import {
  LayoutDashboard, Plus, Lightbulb, Tag, X, Save, Loader2, PanelRightClose, PanelRightOpen
} from 'lucide-react';
// Sprint 29 Bucket BB H24 — lazy split: KnowledgeGraph pulls
// react-force-graph-2d/3d (~1MB combined) and three.js. Defer until
// the user actually opens the Pizarra view.
const KnowledgeGraph = lazy(() =>
  import('../components/shared/KnowledgeGraph').then((m) => ({ default: m.KnowledgeGraph })),
);
import { SmartConnectionsPanel } from '../components/knowledge/SmartConnectionsPanel';
import { EmptyState } from '../components/shared/EmptyState';
import { useRiskEngine } from '../hooks/useRiskEngine';
import { useUniversalKnowledge } from '../contexts/UniversalKnowledgeContext';
import { useProject } from '../contexts/ProjectContext';
import { NodeType, type RiskNode } from '../types';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from '../services/zettelkasten/canonicalKindAlias';
import { getNodeBgClass } from '../utils/nodeTypeUtils';

const QUICK_NODE_TYPES: { type: NodeType; label: string }[] = [
  { type: NodeType.RISK,          label: 'Riesgo' },
  { type: NodeType.CONTROL,       label: 'Control' },
  { type: NodeType.LESSON_LEARNED,label: 'Lección Aprendida' },
  { type: NodeType.BEST_PRACTICE, label: 'Buena Práctica' },
  { type: NodeType.TRAINING,      label: 'Capacitación' },
  { type: NodeType.NORMATIVE,     label: 'Normativa' },
  { type: NodeType.INCIDENT,      label: 'Incidente' },
  { type: NodeType.FINDING,       label: 'Hallazgo' },
];

interface NewNodeForm {
  title: string;
  description: string;
  type: NodeType;
  tags: string;
}

const EMPTY_FORM: NewNodeForm = {
  title: '',
  description: '',
  type: NodeType.LESSON_LEARNED,
  tags: '',
};

export interface PizarraZkSummary {
  canonicalTotal: number;
  normativeAnchors: number;
  siteTopology: number;
  controlsAndTraining: number;
  operationalEvents: number;
}

export function summarizePizarraZkNodes(
  nodes: ReadonlyArray<RiskNode>,
  projectId?: string,
): PizarraZkSummary {
  let normativeAnchors = 0;
  let siteTopology = 0;
  let controlsAndTraining = 0;
  let operationalEvents = 0;

  for (const node of nodes) {
    if (projectId && node.projectId !== projectId) continue;
    const rawKind =
      resolveEffectiveCanonicalKind(
        typeof node.metadata?.canonicalKind === 'string' ? node.metadata.canonicalKind : undefined,
        typeof node.metadata?.flowStage === 'string' ? node.metadata.flowStage : undefined,
      ) ?? (typeof node.metadata?.sourceType === 'string' ? node.metadata.sourceType : undefined);
    if (!rawKind) continue;
    const kind = resolveCanonicalKind(rawKind);
    if (kind.startsWith('norma-')) {
      normativeAnchors += 1;
    } else if (kind.startsWith('site-') || kind.startsWith('beacon-')) {
      siteTopology += 1;
    } else if (
      kind === 'engineering-control' ||
      kind === 'lessons-learned-published' ||
      kind.startsWith('training-') ||
      kind.startsWith('microtraining-') ||
      kind.startsWith('capacitacion-')
    ) {
      controlsAndTraining += 1;
    } else {
      operationalEvents += 1;
    }
  }

  return {
    canonicalTotal: normativeAnchors + siteTopology + controlsAndTraining + operationalEvents,
    normativeAnchors,
    siteTopology,
    controlsAndTraining,
    operationalEvents,
  };
}

export function Pizarra() {
  const { t } = useTranslation();
  const { addNode } = useRiskEngine();
  const { nodes } = useUniversalKnowledge();
  const { selectedProject } = useProject();
  const pizarraZkSummary = useMemo(
    () => summarizePizarraZkNodes(nodes, selectedProject?.id),
    [nodes, selectedProject?.id],
  );
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<NewNodeForm>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [showPanel, setShowPanel] = useState(false);

  const handleSave = async () => {
    if (!form.title.trim() || !selectedProject) return;
    setSaving(true);
    try {
      await addNode({
        title: form.title.trim(),
        description: form.description.trim(),
        type: form.type,
        projectId: selectedProject.id,
        tags: form.tags.split(',').map(t => t.trim()).filter(Boolean),
        connections: [],
        metadata: {},
      });
      setForm(EMPTY_FORM);
      setShowForm(false);
      setSavedFlash(true);
      setTimeout(() => setSavedFlash(false), 2000);
    } finally {
      setSaving(false);
    }
  };

  // Counts
  const totalNodes = nodes.length;
  const lessonNodes = nodes.filter(n => n.type === NodeType.LESSON_LEARNED).length;
  const bestPractices = nodes.filter(n => n.type === NodeType.BEST_PRACTICE).length;
  const orphans = nodes.filter(n => n.connections.length === 0).length;

  return (
    <div className="flex flex-col h-full min-h-screen bg-canvas">
      {/* Header */}
      <div className="flex items-center justify-between px-4 sm:px-6 py-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 backdrop-blur-md shrink-0">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-[var(--accent-primary)]/10 border border-[var(--accent-primary)]/20 flex items-center justify-center">
            <LayoutDashboard className="w-5 h-5 text-[var(--accent-primary)]" />
          </div>
          <div>
            <h1 className="text-lg font-black uppercase tracking-tighter text-primary-token">{t('pizarra.title', 'Pizarra')}</h1>
            <p className="text-[9px] font-bold text-muted-token uppercase tracking-widest">Red de Conocimiento Colaborativa</p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {/* Stats pills */}
          <div className="hidden sm:flex items-center gap-2">
            {[
              { label: 'Nodos', value: totalNodes, color: 'text-[var(--accent-primary)]' },
              { label: 'Lecciones', value: lessonNodes, color: 'text-[var(--accent-success)]' },
              { label: 'Buenas Prácticas', value: bestPractices, color: 'text-[var(--accent-warning)]' },
              { label: 'Sin conexión', value: orphans, color: 'text-[var(--accent-hazard)]' },
            ].map(s => (
              <div key={s.label} className="px-2.5 py-1 bg-[var(--bg-elevated)] rounded-lg border border-[var(--border-subtle)] text-center">
                <p className={`text-sm font-black ${s.color}`}>{s.value}</p>
                <p className="text-[8px] text-muted-token uppercase tracking-widest">{s.label}</p>
              </div>
            ))}
          </div>

          <AnimatePresence>
            {savedFlash && (
              <motion.span
                initial={{ opacity: 0, scale: 0.8 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0 }}
                className="text-xs text-[var(--accent-success)] font-bold"
              >
                ✓ Guardado
              </motion.span>
            )}
          </AnimatePresence>

          <button
            onClick={() => setShowForm(v => !v)}
            className="flex items-center gap-2 px-3 py-2 bg-[var(--accent-primary)] hover:opacity-90 text-[var(--accent-on-primary)] rounded-xl text-xs font-black uppercase tracking-wider transition-colors"
          >
            <Plus className="w-4 h-4" />
            Nuevo nodo
          </button>
        </div>
      </div>

      {/* New node form */}
      {pizarraZkSummary.canonicalTotal > 0 && (
        <div
          data-testid="pizarra-zk-summary"
          className="flex flex-wrap items-center gap-2 px-4 sm:px-6 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 text-xs text-primary-token shrink-0"
        >
          <span className="font-semibold">
            Nodos canónicos ZK ({pizarraZkSummary.canonicalTotal})
          </span>
          {pizarraZkSummary.normativeAnchors > 0 && (
            <span className="rounded-full bg-[var(--bg-elevated)] px-2.5 py-0.5 text-muted-token">
              Normativas: {pizarraZkSummary.normativeAnchors}
            </span>
          )}
          {pizarraZkSummary.siteTopology > 0 && (
            <span className="rounded-full bg-[var(--bg-elevated)] px-2.5 py-0.5 text-muted-token">
              Topología: {pizarraZkSummary.siteTopology}
            </span>
          )}
          {pizarraZkSummary.controlsAndTraining > 0 && (
            <span className="rounded-full bg-[var(--bg-elevated)] px-2.5 py-0.5 text-muted-token">
              Controles/Capacitación: {pizarraZkSummary.controlsAndTraining}
            </span>
          )}
          {pizarraZkSummary.operationalEvents > 0 && (
            <span className="rounded-full bg-[var(--bg-elevated)] px-2.5 py-0.5 text-muted-token">
              Eventos: {pizarraZkSummary.operationalEvents}
            </span>
          )}
        </div>
      )}
      <AnimatePresence>
        {showForm && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="overflow-hidden border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/60 shrink-0"
          >
            <div className="px-4 sm:px-6 py-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {/* Type selector */}
              <div>
                <label className="text-[9px] font-black text-muted-token uppercase tracking-widest block mb-1.5">Tipo</label>
                <div className="flex flex-wrap gap-1.5">
                  {QUICK_NODE_TYPES.map(({ type, label }) => (
                    <button
                      key={type}
                      onClick={() => setForm(f => ({ ...f, type }))}
                      className={`px-2 py-1 rounded-lg text-[9px] font-black uppercase tracking-wider text-white transition-all ${
                        form.type === type
                          ? `${getNodeBgClass(type)} ring-2 ring-white/30`
                          : 'bg-[var(--bg-elevated)] hover:bg-[var(--bg-surface)] text-primary-token'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Title */}
              <div>
                <label className="text-[9px] font-black text-muted-token uppercase tracking-widest block mb-1.5">Título *</label>
                <input
                  value={form.title}
                  onChange={e => setForm(f => ({ ...f, title: e.target.value }))}
                  placeholder={t('pizarra.titlePlaceholder', 'Ej: Uso de doble guante en ácidos...')}
                  className="w-full bg-[var(--bg-elevated)] border border-[var(--border-default)] rounded-xl px-3 py-2 text-sm text-primary-token placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-primary)]/50"
                />
              </div>

              {/* Description */}
              <div>
                <label className="text-[9px] font-black text-muted-token uppercase tracking-widest block mb-1.5">Descripción</label>
                <input
                  value={form.description}
                  onChange={e => setForm(f => ({ ...f, description: e.target.value }))}
                  placeholder={t('pizarra.descPlaceholder', 'Detalle del conocimiento...')}
                  className="w-full bg-[var(--bg-elevated)] border border-[var(--border-default)] rounded-xl px-3 py-2 text-sm text-primary-token placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-primary)]/50"
                />
              </div>

              {/* Tags + actions */}
              <div className="flex flex-col gap-2">
                <div>
                  <label className="text-[9px] font-black text-muted-token uppercase tracking-widest block mb-1.5">
                    <Tag className="w-3 h-3 inline mr-1" />Tags (coma)
                  </label>
                  <input
                    value={form.tags}
                    onChange={e => setForm(f => ({ ...f, tags: e.target.value }))}
                    placeholder={t('pizarra.tagsPlaceholder', 'seguridad, químicos, DS 594')}
                    className="w-full bg-[var(--bg-elevated)] border border-[var(--border-default)] rounded-xl px-3 py-2 text-sm text-primary-token placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-primary)]/50"
                  />
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={() => { setShowForm(false); setForm(EMPTY_FORM); }}
                    className="flex-1 flex items-center justify-center gap-1.5 py-2 bg-[var(--bg-elevated)] hover:bg-[var(--bg-surface)] text-secondary-token rounded-xl text-xs font-bold transition-colors"
                  >
                    <X className="w-3.5 h-3.5" /> Cancelar
                  </button>
                  <button
                    onClick={handleSave}
                    disabled={!form.title.trim() || saving}
                    className="flex-1 flex items-center justify-center gap-1.5 py-2 bg-[var(--accent-primary)] hover:opacity-90 text-[var(--accent-on-primary)] rounded-xl text-xs font-black disabled:opacity-40 transition-colors"
                  >
                    {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                    Guardar
                  </button>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main: graph + smart panel */}
      <div className="flex flex-1 overflow-hidden relative">
        {/* Knowledge graph */}
        <div className="flex-1 overflow-hidden">
          {totalNodes === 0 ? (
            <EmptyState
              mascot
              title="Red de conocimiento vacía"
              description="Crea tu primer nodo para comenzar a mapear riesgos, lecciones y buenas prácticas."
              action={{ label: 'Nuevo nodo', onClick: () => setShowForm(true) }}
            />
          ) : (
            <Suspense fallback={
              <div className="w-full h-[600px] flex items-center justify-center">
                <Loader2 className="w-8 h-8 animate-spin text-[var(--accent-primary)]" />
              </div>
            }>
              <KnowledgeGraph />
            </Suspense>
          )}
        </div>

        {/* Toggle button (mobile) */}
        <button
          onClick={() => setShowPanel(v => !v)}
          aria-label={showPanel ? 'Cerrar panel de conexiones' : 'Abrir panel de conexiones inteligentes'}
          className="sm:hidden absolute bottom-4 right-4 z-20 p-3 bg-[var(--accent-primary)] text-[var(--accent-on-primary)] rounded-2xl shadow-lg"
        >
          {showPanel ? <PanelRightClose className="w-5 h-5" /> : <PanelRightOpen className="w-5 h-5" />}
        </button>

        {/* Smart connections side panel — always visible on sm+, toggleable on mobile */}
        <AnimatePresence>
          <motion.div
            initial={false}
            className={`${showPanel ? 'flex' : 'hidden'} sm:flex flex-col w-72 shrink-0 border-l border-[var(--border-subtle)] overflow-y-auto bg-[var(--bg-surface)]/40 absolute sm:relative inset-y-0 right-0 z-10`}
          >
            <div className="p-3 border-b border-[var(--border-subtle)]">
              <div className="flex items-center gap-2">
                <Lightbulb className="w-4 h-4 text-[var(--accent-warning)]" aria-hidden="true" />
                <span className="text-[10px] font-black uppercase tracking-widest text-secondary-token">Conexiones Inteligentes</span>
              </div>
            </div>
            <SmartConnectionsPanel />
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}
