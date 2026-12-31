import React, { useEffect, useMemo, useRef, useState, lazy, Suspense } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useTranslation } from 'react-i18next';
import { 
  ClipboardCheck, 
  Plus, 
  Search, 
  Filter, 
  Calendar, 
  User, 
  Shield, 
  Activity,
  CheckCircle2,
  Clock,
  Loader2,
  ChevronRight,
  FileText,
  Target
} from 'lucide-react';
import { useRiskEngine } from '../hooks/useRiskEngine';
import { useZkEdges } from '../hooks/useZkEdges';
import { NodeType, RiskNode } from '../types';
import { useProject } from '../contexts/ProjectContext';
import { useFirebase } from '../contexts/FirebaseContext';
import { buildExpressBundle } from '../hooks/useExpressBundle';
import { buildExpressBundleData } from '../services/audit/expressBundlePayload';
import { AddAuditModal } from '../components/audits/AddAuditModal';
import { SafetyInspection } from '../components/safety/SafetyInspection';
import { ISOManagement } from '../components/audits/ISOManagement';
import { ISOAudit } from '../components/audits/ISOAudit';
import { DataLoadErrorBanner } from '../components/shared/DataLoadErrorBanner';
import { AuditExpressButton } from '../components/audit/AuditExpressButton';
import type {
  AuditLifecycleZkNodeType,
  RiskNodePayload,
  RiskNodeSeverity,
} from '../services/zettelkasten/types';
const AuditDetailModal = lazy(() => import('../components/audits/AuditDetailModal').then(m => ({ default: m.AuditDetailModal })));

const AUDITS_CANONICAL_KINDS = new Set([
  'auditoria-interna',
  'auditoria-externa',
  'audit-chain-verified',
  'annual-sgi-review',
]);

export const AUDITS_ZK_NODE_META: Readonly<
  Record<
    AuditLifecycleZkNodeType,
    { title: string; reference: string; defaultSeverity: RiskNodeSeverity }
  >
> = {
  'audit-finding': { title: 'Hallazgo de auditoría', reference: 'ISO-45001', defaultSeverity: 'medium' },
  'audit-non-conformity': { title: 'No conformidad de auditoría', reference: 'ISO-45001', defaultSeverity: 'high' },
  'audit-observation': { title: 'Observación de auditoría', reference: 'ISO-45001', defaultSeverity: 'low' },
  'auditoria-externa': { title: 'Auditoría externa registrada', reference: 'ISO-45001', defaultSeverity: 'info' },
};

/**
 * Pure zero-PII ZK payload builder for audit lifecycle events (PR F9-5).
 */
export function buildAuditsZkSignal(input: {
  projectId: string;
  kind: AuditLifecycleZkNodeType;
  standard?: string;
  clause?: string;
  severity?: RiskNodeSeverity;
  summary?: string;
}): RiskNodePayload | null {
  const projectId = input.projectId.trim();
  if (!projectId) return null;
  const meta = AUDITS_ZK_NODE_META[input.kind];
  const standard = input.standard?.trim() || meta.reference;
  const clause = input.clause?.trim() || null;
  const description = input.summary?.trim() || `${meta.title} (${standard}${clause ? ` ${clause}` : ''}).`;
  return {
    title: meta.title,
    description,
    type: input.kind,
    severity: input.severity ?? meta.defaultSeverity,
    metadata: {
      source: 'audits',
      standard,
      clause,
    },
    connections: [projectId],
    references: [standard],
  };
}

function isAuditEntry(node: RiskNode): boolean {
  if (node.type === NodeType.AUDIT) return true;
  const kind = node.metadata?.canonicalKind ?? node.metadata?.sourceType;
  return typeof kind === 'string' && AUDITS_CANONICAL_KINDS.has(kind);
}

function base64PdfToBlobUrl(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: 'application/pdf' });
  return URL.createObjectURL(blob);
}

export function Audits() {
  const { t } = useTranslation();
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [selectedAudit, setSelectedAudit] = useState<RiskNode | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [view, setView] = useState<'history' | 'inspection' | 'iso'>('history');
  const { nodes, loading, error: nodesError } = useRiskEngine();
  const { selectedProject } = useProject();
  const { edges } = useZkEdges(selectedProject?.id);
  const { user, userRole } = useFirebase();
  const objectUrlRef = useRef<string | null>(null);

  const revokeCurrentObjectUrl = () => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      revokeCurrentObjectUrl();
    };
  }, [selectedProject?.id]);

  async function requestExpressBundle(projectId: string) {
    if (!selectedProject || selectedProject.id !== projectId) {
      throw new Error('Proyecto no disponible');
    }

    const response = await buildExpressBundle(projectId, {
      projectName: selectedProject.name,
      generatedBy: {
        fullName: user?.displayName?.trim() || user?.email?.trim() || 'Usuario autenticado',
        role: userRole,
      },
      data: buildExpressBundleData(nodes, projectId, new Date(), edges),
    });
    const normalizedProjectName = selectedProject.name
      .trim()
      .replace(/[^\p{L}\p{N}]+/gu, '_')
      .replace(/^_+|_+$/g, '');
    const safeProjectName = (normalizedProjectName || 'Proyecto').slice(0, 80);
    revokeCurrentObjectUrl();
    const blobUrl = base64PdfToBlobUrl(response.manifest.indexPdfBase64);
    objectUrlRef.current = blobUrl;
    return {
      downloadUrl: blobUrl,
      fileName: `Auditoria_Express_${safeProjectName}_${response.manifest.generatedAt.slice(0, 10)}.pdf`,
    };
  }

  const audits = useMemo(() => {
    const query = searchTerm.toLowerCase();
    return nodes.filter((n) => (
      isAuditEntry(n) &&
      (!selectedProject || n.projectId === selectedProject.id) &&
      (n.title.toLowerCase().includes(query) ||
        (n.description || '').toLowerCase().includes(query))
    ));
  }, [nodes, selectedProject, searchTerm]);

  const stats = useMemo(() => ({
    total: audits.length,
    planned: audits.filter((a) => a.metadata.status === 'Planificada').length,
    completed: audits.filter((a) => a.metadata.status === 'Completada' || a.metadata.status === 'Completado').length,
    avgScore: audits.length > 0
      ? (audits.reduce((acc, a) => acc + (a.metadata.score || 0), 0) / audits.length).toFixed(1)
      : 0,
  }), [audits]);

  return (
    <div className="p-4 max-w-5xl mx-auto space-y-6">
      <DataLoadErrorBanner error={nodesError} resourceLabel={t('audits.resource_label')} />

      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-12 h-12 rounded-2xl bg-blue-500/10 flex items-center justify-center border border-blue-500/20">
            <ClipboardCheck className="w-6 h-6 text-blue-500" />
          </div>
          <div>
            <h1 className="text-2xl font-black uppercase tracking-tighter text-primary-token">{t('audits.title')}</h1>
            <p className="text-[10px] font-bold text-zinc-500 uppercase tracking-widest">{t('audits.subtitle')}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 bg-zinc-100 dark:bg-zinc-800/50 p-1 rounded-xl overflow-x-auto">
          <button
            onClick={() => setView('history')}
            className={`px-4 py-2 rounded-lg text-[10px] font-black uppercase tracking-widest transition-all whitespace-nowrap ${
              view === 'history' ? 'bg-white dark:bg-zinc-700 text-primary-token shadow-sm' : 'text-muted-token hover:text-zinc-700 dark:hover:text-zinc-300'
            }`}
          >
            {t('audits.tab_history')}
          </button>
          <button
            onClick={() => setView('inspection')}
            className={`px-4 py-2 rounded-lg text-[10px] font-black uppercase tracking-widest transition-all whitespace-nowrap ${
              view === 'inspection' ? 'bg-white dark:bg-zinc-700 text-primary-token shadow-sm' : 'text-muted-token hover:text-zinc-700 dark:hover:text-zinc-300'
            }`}
          >
            {t('audits.tab_inspection')}
          </button>
          <button
            onClick={() => setView('iso')}
            className={`px-4 py-2 rounded-lg text-[10px] font-black uppercase tracking-widest transition-all whitespace-nowrap ${
              view === 'iso' ? 'bg-indigo-500 text-white shadow-sm' : 'text-muted-token hover:text-zinc-700 dark:hover:text-zinc-300'
            }`}
          >
            {t('audits.tab_iso')}
          </button>
        </div>
        <div className="flex items-center gap-2">
          {selectedProject && (
            <AuditExpressButton
              projectId={selectedProject.id}
              onRequest={requestExpressBundle}
            />
          )}
        </div>
      </div>

      <AnimatePresence mode="wait">
        {view === 'inspection' ? (
          <motion.div
            key="inspection"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
          >
            <SafetyInspection />
          </motion.div>
        ) : view === 'iso' ? (
          <motion.div
            key="iso"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
          >
            <ISOManagement />
          </motion.div>
        ) : (
          <motion.div
            key="history"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="space-y-6"
          >
            {/* Stats Grid */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              {[
                { label: t('audits.stats.total'), value: stats.total, icon: Activity, color: 'text-blue-500', bg: 'bg-blue-500/10' },
                { label: t('audits.stats.planned'), value: stats.planned, icon: Clock, color: 'text-amber-500', bg: 'bg-amber-500/10' },
                { label: t('audits.stats.completed'), value: stats.completed, icon: CheckCircle2, color: 'text-[#4db6ac] dark:text-[#d4af37]', bg: 'bg-[#4db6ac]/10' },
                { label: t('audits.stats.avg_score'), value: `${stats.avgScore}%`, icon: Target, color: 'text-indigo-500', bg: 'bg-indigo-500/10' },
              ].map((stat, i) => (
                <motion.div
                  key={stat.label}
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: i * 0.1 }}
                  className="bg-elevated backdrop-blur-sm rounded-2xl p-3 border border-default-token shadow-sm"
                >
                  <div className={`w-7 h-7 rounded-lg ${stat.bg} flex items-center justify-center mb-2`}>
                    <stat.icon className={`w-4 h-4 ${stat.color}`} />
                  </div>
                  <p className="text-[8px] font-black uppercase tracking-widest text-zinc-500">{stat.label}</p>
                  <p className="text-xl font-black text-primary-token tracking-tighter">{stat.value}</p>
                </motion.div>
              ))}
            </div>

            {/* Search & Filter */}
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-400" />
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder={t('audits.search_placeholder')}
                  className="w-full bg-elevated backdrop-blur-sm border border-default-token rounded-xl pl-11 pr-4 py-2.5 text-xs text-primary-token focus:outline-none focus:ring-2 focus:ring-blue-500/20 transition-all"
                />
              </div>
              <button aria-label="Filtrar auditorías" className="p-2.5 bg-elevated backdrop-blur-sm border border-default-token rounded-xl text-zinc-500 hover:text-zinc-900 dark:hover:text-white transition-colors">
                <Filter aria-hidden="true" className="w-4 h-4" />
              </button>
              <motion.button
                whileHover={{ scale: 1.05 }}
                whileTap={{ scale: 0.95 }}
                onClick={() => setIsModalOpen(true)}
                className="bg-zinc-900 dark:bg-white text-white dark:text-zinc-900 px-4 py-2.5 rounded-xl flex items-center gap-2 shadow-lg shadow-black/20 group"
              >
                <Plus className="w-4 h-4 group-hover:rotate-90 transition-transform" />
                <span className="text-[10px] font-black uppercase tracking-widest hidden sm:inline">{t('audits.new_audit')}</span>
              </motion.button>
            </div>

            {/* Audits List */}
            <div className="space-y-3">
              {loading ? (
                <div className="flex flex-col items-center justify-center py-12 gap-3">
                  <Loader2 className="w-8 h-8 text-blue-500 animate-spin" />
                  <p className="text-[10px] font-black uppercase tracking-widest text-zinc-400">{t('audits.syncing')}</p>
                </div>
              ) : audits.length > 0 ? (
                audits.map((audit, i) => (
                  <motion.div
                    key={audit.id}
                    initial={{ opacity: 0, x: -10 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={{ delay: i * 0.05 }}
                    onClick={() => setSelectedAudit(audit)}
                    className="bg-elevated backdrop-blur-sm rounded-2xl p-4 border border-default-token shadow-sm group hover:border-blue-500/30 transition-all cursor-pointer"
                  >
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex-1 space-y-2">
                        <div className="flex items-center gap-2">
                          <span className={`px-2 py-0.5 rounded-md text-[8px] font-black uppercase tracking-widest ${
                            audit.metadata.type === 'Externa' ? 'bg-indigo-500 text-white' : 
                            audit.metadata.type === 'Certificación' ? 'bg-amber-500 text-white' :
                            'bg-zinc-100 dark:bg-zinc-800 text-secondary-token'
                          }`}>
                            {audit.metadata.type || t('audits.type_internal')}
                          </span>
                          <span className={`text-[8px] font-black uppercase tracking-widest ${
                            audit.metadata.status === 'Completada' || audit.metadata.status === 'Completado' ? 'text-[#4db6ac] dark:text-[#d4af37]' : 'text-zinc-400'
                          }`}>
                            {audit.metadata.status}
                          </span>
                        </div>
                        <h3 className="text-sm font-black text-primary-token uppercase tracking-tight group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors">
                          {audit.title}
                        </h3>
                        <p className="text-xs text-muted-token line-clamp-2 leading-relaxed">
                          {audit.description}
                        </p>
                        <div className="flex items-center gap-4 pt-1">
                          <div className="flex items-center gap-1.5">
                            <User className="w-3 h-3 text-zinc-400" />
                            <span className="text-[9px] font-bold text-secondary-token uppercase">{audit.metadata.auditor || 'N/A'}</span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Calendar className="w-3 h-3 text-zinc-400" />
                            <span className="text-[9px] font-bold text-secondary-token uppercase">
                              {audit.metadata.date ? new Date(audit.metadata.date).toLocaleDateString('es-CL') : t('audits.no_date')}
                            </span>
                          </div>
                        </div>
                      </div>
                      <div className="flex flex-col items-end gap-3">
                        <div className="text-right">
                          <p className="text-[10px] font-black text-primary-token tracking-tighter">{audit.metadata.score || 0}%</p>
                          <p className="text-[7px] font-bold text-zinc-400 uppercase tracking-widest">{t('audits.compliance')}</p>
                        </div>
                        <ChevronRight className="w-4 h-4 text-zinc-300 group-hover:text-blue-500 group-hover:translate-x-1 transition-all" />
                      </div>
                    </div>
                  </motion.div>
                ))
              ) : (
                <div className="text-center py-12 bg-white/50 dark:bg-zinc-900/50 rounded-3xl border border-dashed border-default-token">
                  <ClipboardCheck className="w-12 h-12 text-zinc-200 dark:text-zinc-700 mx-auto mb-4" />
                  <p className="text-sm font-bold text-zinc-400 uppercase tracking-widest">{t('audits.empty_title')}</p>
                  <p className="text-[10px] text-zinc-400 mt-1">{t('audits.empty_subtitle')}</p>
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <AddAuditModal 
        isOpen={isModalOpen} 
        onClose={() => setIsModalOpen(false)} 
      />

      {!!selectedAudit && (
        <Suspense fallback={null}>
          <AuditDetailModal
            audit={selectedAudit}
            isOpen={true}
            onClose={() => setSelectedAudit(null)}
          />
        </Suspense>
      )}
    </div>
  );
}
