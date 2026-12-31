import React, { useCallback, useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useTranslation } from 'react-i18next';
import { 
  AlertTriangle, 
  Plus, 
  Search, 
  Filter, 
  MapPin, 
  Clock, 
  Activity,
  CheckCircle2,
  AlertCircle,
  HelpCircle,
  Loader2,
  ChevronRight,
  Zap,
  RefreshCw,
  FileSpreadsheet
} from 'lucide-react';
import { useRiskEngine } from '../hooks/useRiskEngine';
import { NodeType, type RiskNode } from '../types';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from '../services/zettelkasten/canonicalKindAlias';
import { useProject } from '../contexts/ProjectContext';
import { AddFindingModal } from '../components/findings/AddFindingModal';
import { CsvImportExportModal } from '../components/etl/CsvImportExportModal';
import type { FindingCsvRow } from '../services/etl/schemas';
import { generateActionPlan } from '../services/geminiService';
import { logAuditAction } from '../services/auditService';

export type NormalizedFindingStatus = 'open' | 'resolved' | 'unknown';
export type NormalizedFindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'unknown';

const OPEN_STATUSES = new Set(['abierto', 'abierta', 'open', 'pendiente', 'pending']);
const RESOLVED_STATUSES = new Set([
  'cerrado',
  'cerrada',
  'completed',
  'completado',
  'completada',
  'resuelto',
  'resuelta',
  'closed',
  'resolved',
]);

/**
 * P158-03: normalizes heterogeneous finding status values across writers.
 * Missing or unrecognized values (including `'approved'`, `''`, `undefined`)
 * become `'unknown'` — NEVER silently painted green as resolved.
 */
export function normalizeFindingStatus(raw: unknown): NormalizedFindingStatus {
  if (typeof raw !== 'string') return 'unknown';
  const s = raw.trim().toLowerCase();
  if (!s) return 'unknown';
  if (OPEN_STATUSES.has(s)) return 'open';
  if (RESOLVED_STATUSES.has(s)) return 'resolved';
  return 'unknown';
}

/**
 * P158-03: normalizes heterogeneous finding severity values (`severity` / `criticidad`).
 * Missing or unrecognized values return `'unknown'` (neutral badge, never Critical/High).
 */
export function normalizeFindingSeverity(raw: unknown): NormalizedFindingSeverity {
  if (typeof raw !== 'string') return 'unknown';
  const s = raw.trim().toLowerCase();
  if (!s) return 'unknown';
  if (s === 'crítica' || s === 'critica' || s === 'crítico' || s === 'critico' || s === 'critical') {
    return 'critical';
  }
  if (s === 'alta' || s === 'alto' || s === 'high' || s === 'grave') {
    return 'high';
  }
  if (s === 'media' || s === 'medio' || s === 'medium' || s === 'moderada' || s === 'moderado') {
    return 'medium';
  }
  if (s === 'baja' || s === 'bajo' || s === 'low' || s === 'leve') {
    return 'low';
  }
  return 'unknown';
}

/**
 * P158-02: pure mapper from a parsed `FindingCsvRow` into the canonical
 * `RiskNode` (`NodeType.FINDING`) payload written via `useRiskEngine().addNode`.
 */
export function findingsRowToRiskNode(
  row: FindingCsvRow,
  projectId: string | null,
): Omit<RiskNode, 'id' | 'createdAt' | 'updatedAt'> {
  return {
    type: NodeType.FINDING,
    title: row.title,
    description: row.description,
    tags: ['Hallazgo', row.severity, row.category || 'general'].filter(Boolean),
    projectId: projectId ?? undefined,
    connections: [],
    metadata: {
      severity: row.severity,
      status: row.status,
      category: row.category || 'general',
      location: row.location || '',
      source: 'csv_import',
    },
  };
}

/**
 * P158-02: symmetric pure projection from a canonical `NodeType.FINDING`
 * `RiskNode` to a `FindingCsvRow` for CSV export roundtrip.
 */
export function riskNodeToFindingsRow(node: RiskNode): FindingCsvRow {
  const rawSeverity = node.metadata?.severity ?? node.metadata?.criticidad;
  const normSev = normalizeFindingSeverity(rawSeverity);
  const severity: FindingCsvRow['severity'] =
    normSev === 'critical'
      ? 'Crítica'
      : normSev === 'high'
        ? 'Alta'
        : normSev === 'low'
          ? 'Baja'
          : 'Media';

  const rawStatus = node.metadata?.status ?? node.metadata?.estado;
  const normStatus = normalizeFindingStatus(rawStatus);
  const status: FindingCsvRow['status'] =
    normStatus === 'resolved' ? 'Cerrado' : 'Abierto';

  return {
    title: node.title ?? '',
    description: node.description ?? '',
    severity,
    status,
    category: String(node.metadata?.category ?? 'general'),
    location: String(node.metadata?.location ?? ''),
    createdAt: node.createdAt ?? '',
  };
}

const FINDINGS_EPP_VISION_KINDS = new Set([
  'vision-detection-epp-present',
  'vision-detection-epp-missing',
]);

const FINDINGS_HAZARD_VISION_KINDS = new Set([
  'vision-detection-posture-bad',
  'vision-detection-zone-intrusion',
  'vision-detection-fire',
  'vision-detection-smoke',
]);

export interface FindingsZkSummary {
  total: number;
  eppVision: number;
  hazardVision: number;
}

export function summarizeFindingsZkNodes(
  nodes: ReadonlyArray<RiskNode>,
  projectId?: string,
): FindingsZkSummary {
  let eppVision = 0;
  let hazardVision = 0;

  for (const node of nodes) {
    if (projectId && node.projectId !== projectId) continue;
    const rawKind =
      resolveEffectiveCanonicalKind(
        typeof node.metadata?.canonicalKind === 'string' ? node.metadata.canonicalKind : undefined,
        typeof node.metadata?.flowStage === 'string' ? node.metadata.flowStage : undefined,
      ) ?? (typeof node.metadata?.sourceType === 'string' ? node.metadata.sourceType : undefined);
    if (!rawKind) continue;
    const kind = resolveCanonicalKind(rawKind);
    if (FINDINGS_EPP_VISION_KINDS.has(kind)) {
      eppVision += 1;
    } else if (FINDINGS_HAZARD_VISION_KINDS.has(kind)) {
      hazardVision += 1;
    }
  }

  return {
    total: eppVision + hazardVision,
    eppVision,
    hazardVision,
  };
}

export function Findings() {
  const { t } = useTranslation();
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isCsvModalOpen, setIsCsvModalOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [processingId, setProcessingId] = useState<string | null>(null);
  const [showFilters, setShowFilters] = useState(false);
  const [severityFilter, setSeverityFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [planToast, setPlanToast] = useState<{ msg: string; ok: boolean } | null>(null);

  const showPlanToast = (msg: string, ok: boolean) => {
    setPlanToast({ msg, ok });
    setTimeout(() => setPlanToast(null), 5000);
  };
  const { nodes, loading, addNode, addConnection } = useRiskEngine();
  const { selectedProject } = useProject();

  const handleGeneratePlan = async (finding: any) => {
    // P158-01: anchor the origin project BEFORE any async work so a project
    // switch during AI generation can never mix tasks or audit logs across sites.
    const originProjectId = finding.projectId ?? selectedProject?.id;
    setProcessingId(finding.id);
    let created = 0;
    let linked = 0;
    let total = 0;
    try {
      const plan = await generateActionPlan(
        finding.title,
        finding.description,
        finding.metadata?.severity ?? finding.metadata?.criticidad,
      );
      total = plan.tareas.length;

      for (const tarea of plan.tareas) {
        try {
          const taskNode = await addNode({
            type: NodeType.TASK,
            title: tarea.titulo,
            description: tarea.descripcion,
            tags: ['Acción Correctiva', tarea.prioridad, 'IA'],
            projectId: originProjectId,
            connections: [finding.id],
            metadata: {
              priority: tarea.prioridad,
              deadline: `${tarea.plazoDias} días`,
              status: 'pending',
              source: 'AI_Finding_Plan'
            }
          });
          if (taskNode) {
            created++;
            const didLink = await addConnection(finding.id, taskNode.id);
            if (didLink) {
              linked++;
            }
          }
        } catch {
          // Continue — partial success is better than total failure
        }
      }

      await logAuditAction(
        'GENERATE_ACTION_PLAN',
        'Findings',
        {
          findingId: finding.id,
          findingTitle: finding.title,
          tasksGenerated: linked,
          tasksCreated: created,
          tasksLinked: linked,
        },
        originProjectId
      );

      if (total > 0 && linked === total) {
        showPlanToast(t('findings.toast_success', { count: linked }), true);
      } else if (linked > 0) {
        showPlanToast(t('findings.toast_partial', { created: linked, total }), false);
      } else if (created > 0) {
        showPlanToast(
          `Se crearon ${created} de ${total} tareas, pero ninguna pudo vincularse al hallazgo.`,
          false,
        );
      } else {
        showPlanToast(t('findings.toast_partial', { created: 0, total }), false);
      }
    } catch {
      if (linked > 0) {
        showPlanToast(t('findings.toast_partial_error', { created: linked, total }), false);
      } else {
        showPlanToast(t('findings.toast_error'), false);
      }
    } finally {
      setProcessingId(null);
    }
  };

  // P158-02: canonical CSV import writes RiskNodes (NodeType.FINDING) via
  // useRiskEngine().addNode — never writes to `projects/{pid}/findings`.
  const handleImportFindingRows = useCallback(
    async (rows: FindingCsvRow[]) => {
      const targetProjectId = selectedProject?.id ?? null;
      let written = 0;
      let failed = 0;
      const rowErrors: Array<{ row: number; reason: string }> = [];

      for (let i = 0; i < rows.length; i++) {
        try {
          const created = await addNode(
            findingsRowToRiskNode(rows[i], targetProjectId),
          );
          if (created) {
            written += 1;
          } else {
            failed += 1;
            rowErrors.push({
              row: i + 1,
              reason: 'No se pudo guardar el hallazgo en el proyecto activo.',
            });
          }
        } catch {
          failed += 1;
          rowErrors.push({
            row: i + 1,
            reason: 'Error al guardar el hallazgo en el grafo de riesgos.',
          });
        }
      }

      return { written, failed, rowErrors };
    },
    [addNode, selectedProject?.id],
  );

  const projectFindings = useMemo(
    () =>
      nodes.filter((n) => {
        if (n.type !== NodeType.FINDING) return false;
        if (selectedProject && n.projectId !== selectedProject.id) return false;
        return true;
      }),
    [nodes, selectedProject],
  );

  const exportFindingRows = useMemo(
    () => projectFindings.map(riskNodeToFindingsRow),
    [projectFindings],
  );

  const visionZkSummary = useMemo(
    () => summarizeFindingsZkNodes(nodes, selectedProject?.id),
    [nodes, selectedProject?.id],
  );

  const findings = projectFindings.filter(n => {
    const term = searchTerm.toLowerCase();
    if (term && !n.title.toLowerCase().includes(term) && !(n.description || '').toLowerCase().includes(term)) return false;
    if (severityFilter !== 'all') {
      const normalizedFilter = normalizeFindingSeverity(severityFilter);
      const normalizedSev = normalizeFindingSeverity(n.metadata?.severity ?? n.metadata?.criticidad);
      if (normalizedFilter !== 'unknown' && normalizedSev !== normalizedFilter) return false;
    }
    if (statusFilter !== 'all') {
      const normalizedStatus = normalizeFindingStatus(n.metadata?.status ?? n.metadata?.estado);
      if (normalizedStatus !== statusFilter) return false;
    }
    return true;
  });

  // P158-03: metrics partition findings cleanly so total === open + resolved + unknown.
  const stats = findings.reduce(
    (acc, f) => {
      acc.total += 1;
      const st = normalizeFindingStatus(f.metadata?.status ?? f.metadata?.estado);
      if (st === 'open') acc.open += 1;
      else if (st === 'resolved') acc.resolved += 1;
      else acc.unknown += 1;

      const sev = normalizeFindingSeverity(f.metadata?.severity ?? f.metadata?.criticidad);
      if (sev === 'critical') acc.critical += 1;
      return acc;
    },
    { total: 0, open: 0, critical: 0, resolved: 0, unknown: 0 },
  );

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto w-full overflow-hidden box-border space-y-6">
      {/* Plan toast */}
      <AnimatePresence>
        {planToast && (
          <motion.div
            initial={{ opacity: 0, y: -16 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -16 }}
            data-testid="findings-plan-toast"
            className={`fixed top-4 left-1/2 -translate-x-1/2 z-50 px-5 py-3 rounded-2xl shadow-xl text-sm font-bold flex items-center gap-3 ${
              planToast.ok
                ? 'bg-emerald-600 text-white'
                : 'bg-amber-500 text-white'
            }`}
          >
            {planToast.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertCircle className="w-4 h-4 shrink-0" />}
            {planToast.msg}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-12 h-12 rounded-2xl bg-amber-500/10 flex items-center justify-center border border-amber-500/20 shrink-0">
            <AlertTriangle className="w-6 h-6 text-amber-500" />
          </div>
          <div>
            <h1 className="text-xl sm:text-2xl font-black uppercase tracking-tighter text-primary-token leading-tight">{t('findings.title')}</h1>
            <p className="text-[9px] sm:text-[10px] font-bold text-zinc-500 uppercase tracking-widest mt-0.5">{t('findings.subtitle')}</p>
          </div>
        </div>
        <div className="flex flex-col sm:flex-row gap-2 w-full sm:w-auto">
          <motion.button
            whileHover={{ scale: 1.05 }}
            whileTap={{ scale: 0.95 }}
            onClick={() => setIsCsvModalOpen(true)}
            className="bg-teal-600 text-white px-3 py-2.5 sm:py-2 rounded-xl flex items-center justify-center gap-2 shadow-lg shadow-teal-500/20 w-full sm:w-auto"
          >
            <FileSpreadsheet className="w-4 h-4" />
            <span className="text-xs sm:text-sm font-black uppercase tracking-widest">{t('findings.csv')}</span>
          </motion.button>
          <motion.button
            whileHover={{ scale: 1.05 }}
            whileTap={{ scale: 0.95 }}
            onClick={() => setIsModalOpen(true)}
            data-testid="new-finding-button"
            className="bg-zinc-900 dark:bg-white text-white dark:text-zinc-900 px-4 py-2.5 sm:py-2 rounded-xl flex items-center justify-center gap-2 shadow-lg shadow-black/20 dark:shadow-white/10 group w-full sm:w-auto"
          >
            <Plus className="w-4 h-4 group-hover:rotate-90 transition-transform" />
            <span className="text-xs sm:text-sm font-black uppercase tracking-widest">{t('findings.new_finding')}</span>
          </motion.button>
        </div>
      </div>

      {visionZkSummary.total > 0 && (
        <div
          data-testid="findings-zk-summary"
          className="flex flex-wrap items-center gap-2 rounded-2xl border border-default-token bg-surface px-4 py-2.5 text-xs text-primary-token"
        >
          <span className="font-semibold">
            Detecciones de visión en grafo ({visionZkSummary.total})
          </span>
          {visionZkSummary.eppVision > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              EPP visión: {visionZkSummary.eppVision}
            </span>
          )}
          {visionZkSummary.hazardVision > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Riesgos/Zonas visión: {visionZkSummary.hazardVision}
            </span>
          )}
        </div>
      )}

      {/* Stats Grid (total === open + resolved + unknown) */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 sm:gap-4">
        {[
          { testId: 'findings-stat-total', label: t('findings.stats.total'), value: stats.total, icon: Activity, color: 'text-blue-500', bg: 'bg-blue-500/10' },
          { testId: 'findings-stat-open', label: t('findings.stats.open'), value: stats.open, icon: AlertCircle, color: 'text-amber-500', bg: 'bg-amber-500/10' },
          { testId: 'findings-stat-critical', label: t('findings.stats.critical'), value: stats.critical, icon: AlertTriangle, color: 'text-rose-500', bg: 'bg-rose-500/10' },
          { testId: 'findings-stat-resolved', label: t('findings.stats.resolved'), value: stats.resolved, icon: CheckCircle2, color: 'text-emerald-500', bg: 'bg-emerald-500/10' },
          { testId: 'findings-stat-unknown', label: 'Por revisar', value: stats.unknown, icon: HelpCircle, color: 'text-zinc-500', bg: 'bg-zinc-500/10' },
        ].map((stat, i) => (
          <motion.div
            key={stat.testId}
            data-testid={stat.testId}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: i * 0.1 }}
            className="bg-zinc-50 dark:bg-zinc-900/50 rounded-2xl p-4 border border-default-token shadow-sm"
          >
            <div className={`w-8 h-8 sm:w-10 sm:h-10 rounded-xl ${stat.bg} flex items-center justify-center mb-3`}>
              <stat.icon className={`w-4 h-4 sm:w-5 sm:h-5 ${stat.color}`} />
            </div>
            <p className="text-[9px] sm:text-[10px] font-black uppercase tracking-widest text-zinc-500 mb-1">{stat.label}</p>
            <p className="text-xl sm:text-2xl font-black text-primary-token tracking-tighter leading-none">{stat.value}</p>
          </motion.div>
        ))}
      </div>

      {/* Search & Filter */}
      <div className="flex flex-col sm:flex-row gap-3 sm:gap-4">
        <div className="relative flex-1">
          <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 sm:w-5 sm:h-5 text-zinc-400" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder={t('findings.search_placeholder')}
            className="w-full bg-zinc-50 dark:bg-zinc-900/50 border border-default-token rounded-xl pl-10 sm:pl-12 pr-4 py-2.5 sm:py-3 text-xs sm:text-sm text-primary-token focus:outline-none focus:ring-2 focus:ring-amber-500/50 transition-all placeholder:text-zinc-500"
          />
        </div>
        <button
          onClick={() => setShowFilters(f => !f)}
          className={`flex items-center justify-center gap-2 px-4 py-2.5 sm:py-3 border rounded-xl transition-colors w-full sm:w-auto text-xs sm:text-sm font-medium ${
            showFilters || severityFilter !== 'all' || statusFilter !== 'all'
              ? 'bg-amber-500 border-amber-500 text-white'
              : 'bg-zinc-50 dark:bg-zinc-900/50 border-default-token text-muted-token hover:text-zinc-900 dark:hover:text-white'
          }`}
        >
          <Filter className="w-4 h-4 sm:w-5 sm:h-5" />
          <span>{t('findings.filters')}{(severityFilter !== 'all' || statusFilter !== 'all') ? ' •' : ''}</span>
        </button>
      </div>

      {showFilters && (
        <div className="flex flex-wrap gap-4 p-4 bg-zinc-50 dark:bg-zinc-900/30 border border-default-token rounded-2xl">
          <div className="flex flex-col gap-1.5">
            <span className="text-[10px] font-black text-zinc-500 uppercase tracking-widest">{t('findings.severity')}</span>
            <div className="flex gap-2 flex-wrap">
              {[{ v: 'all', label: t('findings.sev_all') }, { v: 'crítica', label: t('findings.sev_critical') }, { v: 'alta', label: t('findings.sev_high') }, { v: 'media', label: t('findings.sev_medium') }, { v: 'baja', label: t('findings.sev_low') }].map(opt => (
                <button
                  key={opt.v}
                  onClick={() => setSeverityFilter(opt.v)}
                  className={`px-3 py-1 rounded-lg text-[10px] font-black uppercase tracking-widest transition-colors ${
                    severityFilter === opt.v ? 'bg-amber-500 text-white' : 'bg-zinc-200 dark:bg-zinc-800 text-secondary-token hover:bg-zinc-300 dark:hover:bg-zinc-700'
                  }`}
                >{opt.label}</button>
              ))}
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-[10px] font-black text-zinc-500 uppercase tracking-widest">{t('findings.status')}</span>
            <div className="flex gap-2 flex-wrap">
              {[
                { v: 'all', label: t('findings.st_all') },
                { v: 'open', label: t('findings.st_open') },
                { v: 'resolved', label: t('findings.st_closed') },
                { v: 'unknown', label: 'Por revisar' },
              ].map(opt => (
                <button
                  key={opt.v}
                  onClick={() => setStatusFilter(opt.v)}
                  data-testid={`findings-filter-status-${opt.v}`}
                  className={`px-3 py-1 rounded-lg text-[10px] font-black uppercase tracking-widest transition-colors ${
                    statusFilter === opt.v ? 'bg-amber-500 text-white' : 'bg-zinc-200 dark:bg-zinc-800 text-secondary-token hover:bg-zinc-300 dark:hover:bg-zinc-700'
                  }`}
                >{opt.label}</button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Findings List */}
      <div className="space-y-3 sm:space-y-4">
        {loading ? (
          <div className="flex flex-col items-center justify-center py-12 sm:py-20 gap-3 sm:gap-4">
            <Loader2 className="w-8 h-8 sm:w-10 sm:h-10 text-amber-500 animate-spin" />
            <p className="text-[10px] sm:text-xs font-black uppercase tracking-widest text-zinc-400">{t('findings.syncing')}</p>
          </div>
        ) : findings.length > 0 ? (
          findings.map((finding, i) => {
            const rawStatus = finding.metadata?.status ?? finding.metadata?.estado;
            const normalizedStatus = normalizeFindingStatus(rawStatus);
            const statusClasses =
              normalizedStatus === 'open'
                ? 'border-amber-500/20 text-amber-600 dark:text-amber-400 bg-amber-500/10'
                : normalizedStatus === 'resolved'
                  ? 'border-emerald-500/20 text-emerald-600 dark:text-emerald-400 bg-emerald-500/10'
                  : 'border-zinc-400/30 text-zinc-600 dark:text-zinc-300 bg-zinc-500/10';
            const statusLabel =
              normalizedStatus === 'unknown'
                ? 'Por revisar'
                : typeof rawStatus === 'string' && rawStatus.trim()
                  ? rawStatus
                  : normalizedStatus === 'open'
                    ? 'Abierto'
                    : 'Cerrado';

            const rawSeverity = finding.metadata?.severity ?? finding.metadata?.criticidad;
            const normalizedSeverity = normalizeFindingSeverity(rawSeverity);
            const severityClasses =
              normalizedSeverity === 'critical'
                ? 'bg-rose-500 text-white'
                : normalizedSeverity === 'high'
                  ? 'bg-amber-500 text-white'
                  : 'bg-zinc-200 dark:bg-zinc-800 text-secondary-token';
            const severityLabel =
              typeof rawSeverity === 'string' && rawSeverity.trim()
                ? rawSeverity
                : 'Sin severidad';

            return (
              <motion.div
                key={finding.id}
                initial={{ opacity: 0, x: -10 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: i * 0.05 }}
                className="bg-zinc-50 dark:bg-zinc-900/50 rounded-2xl p-4 sm:p-5 border border-default-token shadow-sm group hover:border-amber-500/30 transition-all cursor-pointer"
              >
                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                  <div className="flex-1 space-y-2 w-full min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        data-testid={`finding-severity-${finding.id}`}
                        className={`px-2 py-0.5 rounded-md text-[9px] sm:text-[10px] font-black uppercase tracking-widest ${severityClasses}`}
                      >
                        {severityLabel}
                      </span>
                      {finding.metadata?.category && (
                        <span className="text-[9px] sm:text-[10px] font-black uppercase tracking-widest text-muted-token truncate">
                          {finding.metadata.category}
                        </span>
                      )}
                    </div>
                    <h3 className="text-sm sm:text-base font-black text-primary-token uppercase tracking-tight group-hover:text-amber-600 dark:group-hover:text-amber-400 transition-colors truncate">
                      {finding.title}
                    </h3>
                    <p className="text-xs sm:text-sm text-secondary-token line-clamp-2 leading-relaxed">
                      {finding.description}
                    </p>
                    <div className="flex flex-wrap items-center gap-3 sm:gap-4 pt-2">
                      {finding.metadata?.location && (
                        <div className="flex items-center gap-1.5">
                          <MapPin className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-zinc-400" />
                          <span className="text-[9px] sm:text-[10px] font-bold text-secondary-token uppercase truncate max-w-[120px] sm:max-w-[200px]">{finding.metadata.location}</span>
                        </div>
                      )}
                      <div className="flex items-center gap-1.5">
                        <Clock className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-zinc-400" />
                        <span className="text-[9px] sm:text-[10px] font-bold text-secondary-token uppercase">
                          {new Date(finding.createdAt).toLocaleDateString('es-CL')}
                        </span>
                      </div>
                      {finding.isPendingSync && (
                        <span className="px-1.5 py-0.5 rounded bg-orange-500/20 text-orange-600 dark:text-orange-400 text-[9px] sm:text-[10px] font-black uppercase tracking-widest flex items-center gap-1">
                          <RefreshCw className="w-3 h-3 animate-spin" />
                          {t('findings.pending')}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex sm:flex-col items-center sm:items-end gap-3 w-full sm:w-auto justify-between sm:justify-start mt-2 sm:mt-0 pt-3 sm:pt-0 border-t sm:border-t-0 border-default-token shrink-0">
                    <div
                      data-testid={`finding-status-${finding.id}`}
                      data-status={normalizedStatus}
                      className={`px-2.5 py-1 rounded-lg text-[9px] sm:text-[10px] font-black uppercase tracking-widest border ${statusClasses}`}
                    >
                      {statusLabel}
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleGeneratePlan(finding);
                        }}
                        disabled={processingId === finding.id}
                        className="flex items-center gap-1.5 px-3 py-1.5 bg-zinc-900 dark:bg-white text-white dark:text-zinc-900 rounded-lg text-[9px] sm:text-[10px] font-black uppercase tracking-widest hover:scale-105 transition-all disabled:opacity-50 disabled:hover:scale-100"
                      >
                        {processingId === finding.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Zap className="w-3.5 h-3.5 text-amber-400 dark:text-amber-500" />}
                        {t('findings.ai_plan')}
                      </button>
                      <ChevronRight className="w-5 h-5 text-zinc-400 group-hover:text-amber-500 group-hover:translate-x-1 transition-all hidden sm:block" />
                    </div>
                  </div>
                </div>
              </motion.div>
            );
          })
        ) : (
          <div className="text-center py-12 sm:py-20 bg-zinc-50 dark:bg-zinc-900/50 rounded-3xl border border-dashed border-default-token">
            <AlertTriangle className="w-12 h-12 sm:w-16 sm:h-16 text-zinc-300 dark:text-zinc-700 mx-auto mb-4" />
            <p className="text-sm sm:text-base font-bold text-muted-token uppercase tracking-widest">{t('findings.empty_title')}</p>
            <p className="text-[10px] sm:text-xs text-zinc-400 dark:text-zinc-500 mt-1">{t('findings.empty_subtitle')}</p>
          </div>
        )}
      </div>

      <AddFindingModal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
      />
      <CsvImportExportModal
        isOpen={isCsvModalOpen}
        onClose={() => setIsCsvModalOpen(false)}
        entityType="findings"
        projectId={selectedProject?.id ?? null}
        liveExportRows={exportFindingRows}
        onImportRows={handleImportFindingRows}
      />
    </div>
  );
}
