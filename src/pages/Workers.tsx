import React, { useState, useEffect, useMemo, lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { motion, AnimatePresence } from 'framer-motion';
import { PersonalizedSafetyPlan } from '../components/workers/PersonalizedSafetyPlan';
import { TrainingRecommendations } from '../components/workers/TrainingRecommendations';
import { 
  UserPlus, 
  Search, 
  Filter, 
  MoreVertical, 
  Mail, 
  Phone, 
  Calendar,
  Shield,
  FileText,
  QrCode,
  BrainCircuit,
  GraduationCap,
  X,
  ShieldCheck,
  WifiOff,
  ChevronDown
} from 'lucide-react';
import { useFirestoreCollection } from '../hooks/useFirestoreCollection';
import { useProject } from '../contexts/ProjectContext';
import { useRiskEngine } from '../hooks/useRiskEngine';
import { DataLoadErrorBanner } from '../components/shared/DataLoadErrorBanner';
import { Worker, type RiskNode } from '../types';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from '../services/zettelkasten/canonicalKindAlias';
import type {
  RiskNodePayload,
  RiskNodeSeverity,
  WorkerLifecycleZkNodeType,
} from '../services/zettelkasten/types';
import { AddWorkerModal } from '../components/workers/AddWorkerModal';
import { EditWorkerModal } from '../components/workers/EditWorkerModal';
import { EPPModal } from '../components/workers/EPPModal';
import { ConfirmDialog } from '../components/shared/ConfirmDialog';
import { DocsModal } from '../components/workers/DocsModal';
import { QRCodeModal } from '../components/workers/QRCodeModal';
import { MassImportModal } from '../components/workers/MassImportModal';
import { AccessControlModal } from '../components/workers/AccessControlModal';
import { TraceabilityModal } from '../components/workers/TraceabilityModal';
const LaborManagementModal = lazy(() => import('../components/workers/LaborManagementModal').then(m => ({ default: m.LaborManagementModal })));
import { UserProfileModal } from '../components/workers/UserProfileModal';
import { Database, RefreshCw, FileSignature, Star } from 'lucide-react';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { logger } from '../utils/logger';
import { EmptyState } from '../components/shared/EmptyState';
import { humanErrorFromBody } from '../lib/humanError';

export interface WorkersZkSummary {
  total: number;
  medicalClearances: number;
  hvPermits: number;
  eppSignals: number;
  trainingSignals: number;
  certifications: number;
}

export function summarizeWorkersZkNodes(
  nodes: ReadonlyArray<RiskNode>,
  projectId?: string,
): WorkersZkSummary {
  let medicalClearances = 0;
  let hvPermits = 0;
  let eppSignals = 0;
  let trainingSignals = 0;
  let certifications = 0;

  for (const node of nodes) {
    if (projectId && node.projectId !== projectId) continue;
    const rawKind =
      resolveEffectiveCanonicalKind(
        typeof node.metadata?.canonicalKind === 'string' ? node.metadata.canonicalKind : undefined,
        typeof node.metadata?.flowStage === 'string' ? node.metadata.flowStage : undefined,
      ) ?? (typeof node.metadata?.sourceType === 'string' ? node.metadata.sourceType : undefined);
    if (!rawKind) continue;
    const kind = resolveCanonicalKind(rawKind);
    if (kind === 'worker-medical-clearance') {
      medicalClearances += 1;
    } else if (kind === 'worker-hv-electrical-permit') {
      hvPermits += 1;
    } else if (kind === 'epp-replacement-due' || kind === 'epp-inspection') {
      eppSignals += 1;
    } else if (kind === 'microtraining-assigned' || kind === 'microtraining-completed') {
      trainingSignals += 1;
    } else if (kind.startsWith('cert-')) {
      certifications += 1;
    }
  }

  return {
    total: medicalClearances + hvPermits + eppSignals + trainingSignals + certifications,
    medicalClearances,
    hvPermits,
    eppSignals,
    trainingSignals,
    certifications,
  };
}

export const WORKERS_ZK_NODE_META: Readonly<
  Record<
    WorkerLifecycleZkNodeType,
    { title: string; reference: string; defaultSeverity: RiskNodeSeverity }
  >
> = {
  'worker-profile': { title: 'Perfil operacional de trabajador', reference: 'DS-44/2024', defaultSeverity: 'info' },
  'cert-iperc': { title: 'Certificación IPERC', reference: 'DS-44/2024', defaultSeverity: 'info' },
  'cert-altura': { title: 'Certificación trabajo en altura', reference: 'DS-594', defaultSeverity: 'info' },
  'cert-confinado': { title: 'Certificación espacio confinado', reference: 'OSHA-1910-146', defaultSeverity: 'info' },
  'cert-rigger': { title: 'Certificación rigger/aparejador', reference: 'ASME-B30', defaultSeverity: 'info' },
  'cert-grua': { title: 'Certificación operador de grúa', reference: 'ASME-B30', defaultSeverity: 'info' },
  'cert-soldador': { title: 'Certificación soldador', reference: 'AWS-D1.1', defaultSeverity: 'info' },
  'manual-handling-load': { title: 'Carga de manipulación manual sobre límite', reference: 'Ley-20949', defaultSeverity: 'medium' },
  'worker-vacation-window': { title: 'Ventana de vacaciones registrada', reference: 'internal', defaultSeverity: 'info' },
  'worker-shift-pattern': { title: 'Patrón de turno operacional', reference: 'Ley-20949', defaultSeverity: 'info' },
  'worker-overtime-alert': { title: 'Alerta de sobretiempo sostenido', reference: 'Ley-20949', defaultSeverity: 'high' },
  'subcontractor-credential': { title: 'Credencial vigente de subcontratista', reference: 'DS-76', defaultSeverity: 'info' },
  'visitor-induction': { title: 'Inducción de visitante en faena', reference: 'DS-44/2024', defaultSeverity: 'info' },
};

/**
 * Pure zero-PII ZK payload builder for worker lifecycle/certification events (PR F9-5).
 * Never embeds worker names, RUTs, emails, UIDs, or phone numbers.
 */
export function buildWorkersZkSignal(input: {
  projectId: string;
  kind: WorkerLifecycleZkNodeType;
  roleCategory?: string;
  summary?: string;
  severity?: RiskNodeSeverity;
  metricValue?: number;
}): RiskNodePayload | null {
  const projectId = input.projectId.trim();
  if (!projectId) return null;
  const meta = WORKERS_ZK_NODE_META[input.kind];
  const roleCategory = input.roleCategory?.trim();
  const description = input.summary?.trim() || `${meta.title} (${meta.reference}).`;
  return {
    title: meta.title,
    description,
    type: input.kind,
    severity: input.severity ?? meta.defaultSeverity,
    metadata: {
      source: 'workers',
      roleCategory: roleCategory || null,
      metricValue: typeof input.metricValue === 'number' && Number.isFinite(input.metricValue)
        ? input.metricValue
        : null,
    },
    connections: [projectId],
    references: [meta.reference],
  };
}

export function Workers() {
  const { selectedProject } = useProject();
  const { t } = useTranslation();
  if (!selectedProject) {
    return (
      <section className="p-4 sm:p-6 max-w-7xl mx-auto">
        <h1 className="text-2xl font-bold text-primary-token">{t('workers.title')}</h1>
        <p className="mt-2 text-muted-token">{t('workers.select_project')}</p>
      </section>
    );
  }
  return <ProjectWorkers key={selectedProject.id} selectedProject={selectedProject} />;
}

function ProjectWorkers({ selectedProject }: {
  selectedProject: NonNullable<ReturnType<typeof useProject>['selectedProject']>;
}) {
  const { t } = useTranslation();
  const [searchTerm, setSearchTerm] = useState('');
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [workerToEdit, setWorkerToEdit] = useState<Worker | null>(null);
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [selectedWorker, setSelectedWorker] = useState<Worker | null>(null);
  const [filterRole, setFilterRole] = useState('all');
  const [activeDropdown, setActiveDropdown] = useState<string | null>(null);

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (activeDropdown && !(e.target as Element).closest('.dropdown-container')) {
        setActiveDropdown(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [activeDropdown]);
  const [activeModal, setActiveModal] = useState<'epp' | 'docs' | 'qr' | 'safety-plan' | 'training' | 'access' | 'traceability' | 'labor' | 'user-profile' | null>(null);
  const isOnline = useOnlineStatus();
  
  const collectionPath = `projects/${selectedProject.id}/workers`;
  
  const [archiveWorkerId, setArchiveWorkerId] = useState<string | null>(null);

  const handleArchive = (workerId: string) => setArchiveWorkerId(workerId);

  // Bloque E1 — worker records are legally retained (DS44 / Ley 16.744): the
  // UI ARCHIVES via the audited server route, never a client hard-delete. The
  // worker's history stays on their portable account; account-level erasure
  // (Ley 21.719 / GDPR) is the separate accountRouter /anonymize flow.
  const doArchiveWorker = async () => {
    if (!archiveWorkerId || !selectedProject) return;
    try {
      const { apiAuthHeaderOrThrow } = await import('../lib/apiAuth');
      const res = await fetch(
        `/api/projects/${selectedProject.id}/workers/${archiveWorkerId}/archive`,
        { method: 'POST', headers: { Authorization: await apiAuthHeaderOrThrow() } },
      );
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(humanErrorFromBody(detail, res.status));
      }
    } catch (error) {
      logger.error('Error archiving worker:', error);
    } finally {
      setArchiveWorkerId(null);
    }
  };

  // Query workers for the selected project (now automatically includes pending actions)
  const { data: workers, loading, error: workersError } = useFirestoreCollection<Worker & { isPendingSync?: boolean }>(collectionPath);
  const { nodes: zkNodes } = useRiskEngine();
  const zkSummary = useMemo(
    () => summarizeWorkersZkNodes(zkNodes, selectedProject.id),
    [zkNodes, selectedProject.id],
  );
  
  const filteredWorkers = workers.filter(worker => {
    const matchesSearch = (worker.name || '').toLowerCase().includes(String(searchTerm || '').toLowerCase()) ||
                          (worker.email || '').toLowerCase().includes(String(searchTerm || '').toLowerCase()) ||
                          (worker.role || '').toLowerCase().includes(String(searchTerm || '').toLowerCase());
    const matchesRole = filterRole === 'all' || worker.role === filterRole;
    return matchesSearch && matchesRole;
  });

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto w-full overflow-hidden box-border">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6 sm:mb-8">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-primary-token tracking-tight leading-tight">{t('workers.title')}</h1>
          <p className="text-muted-token mt-1 text-xs sm:text-sm">
            {t('workers.managing_for', { project: selectedProject.name })}
          </p>
        </div>
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
          <button 
            onClick={() => setIsImportModalOpen(true)}
            disabled={!isOnline}
            title={!isOnline ? t('workers.requires_internet') : ''}
            className={`flex items-center justify-center gap-2 px-4 py-2.5 sm:py-2 rounded-xl font-medium transition-all active:scale-95 text-xs sm:text-sm ${
              !isOnline
                ? 'bg-elevated/50 text-muted-token cursor-not-allowed'
                : 'bg-elevated hover:bg-zinc-200 dark:hover:bg-zinc-700 text-primary-token'
            }`}
          >
            {!isOnline ? <WifiOff className="w-4 h-4 sm:w-5 sm:h-5" /> : <QrCode className="w-4 h-4 sm:w-5 sm:h-5" />}
            <span>{!isOnline ? t('workers.requires_connection') : t('workers.mass_import')}</span>
          </button>
          <button 
            onClick={() => setIsAddModalOpen(true)}
            className="flex items-center justify-center gap-2 accent-bg hover:opacity-90 accent-on-primary-text px-4 py-2.5 sm:py-2 rounded-xl font-medium transition-all active:scale-95 shadow-lg shadow-[#4db6ac]/20 text-xs sm:text-sm"
          >
            <UserPlus className="w-4 h-4 sm:w-5 sm:h-5" />
            <span>{t('workers.add_worker')}</span>
          </button>
        </div>
      </div>

      <DataLoadErrorBanner error={workersError} resourceLabel={t('workers.resource_label')} />

      {zkSummary.total > 0 && (
        <div
          data-testid="workers-zk-summary"
          className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-default-token bg-surface px-3.5 py-2.5 text-xs text-primary-token"
        >
          <span className="font-semibold">
            Señales ZK de personal ({zkSummary.total})
          </span>
          {zkSummary.medicalClearances > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Aptitud médica: {zkSummary.medicalClearances}
            </span>
          )}
          {zkSummary.hvPermits > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Permisos AT: {zkSummary.hvPermits}
            </span>
          )}
          {zkSummary.eppSignals > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Señales EPP: {zkSummary.eppSignals}
            </span>
          )}
          {zkSummary.trainingSignals > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Microcapacitaciones: {zkSummary.trainingSignals}
            </span>
          )}
          {zkSummary.certifications > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Certificaciones: {zkSummary.certifications}
            </span>
          )}
        </div>
      )}

      {/* Filters & Search */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 sm:gap-4 mb-6">
        <div className="md:col-span-2 relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 sm:w-5 sm:h-5 text-zinc-500" />
          <input
            type="text"
            placeholder={t('workers.search_placeholder')}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full bg-surface border border-default-token rounded-xl py-2.5 pl-9 sm:pl-10 pr-4 text-xs sm:text-sm text-primary-token placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-[#4db6ac]/50 transition-all shadow-sm"
          />
        </div>
        <div className="relative">
          <select
            value={filterRole}
            onChange={(e) => setFilterRole(e.target.value)}
            className="w-full bg-surface border border-default-token rounded-xl py-2.5 pl-4 pr-10 text-xs sm:text-sm text-primary-token focus:outline-none focus:ring-2 focus:ring-[#4db6ac]/50 appearance-none transition-all shadow-sm"
          >
            <option value="all">{t('workers.all_roles')}</option>
            <option value="Prevencionista">Prevencionista</option>
            <option value="Director_Obra">Director de Obra</option>
            <option value="Medico_Ocupacional">Médico Ocupacional</option>
            <option value="Topografo">Topógrafo</option>
            <option value="Pintor">Pintor</option>
            <option value="Maquinista">Maquinista</option>
            <option value="Electrico">Eléctrico</option>
            <option value="Soldador">Soldador</option>
            <option value="Mecanico">Mecánico</option>
            <option value="Operario">Operario General</option>
            <option value="Contratista">Contratista Independiente</option>
            <option value="Gerente">Gerente</option>
          </select>
          <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-500 pointer-events-none" />
        </div>
      </div>

      {/* Workers Grid */}
      {loading ? (
        <div className="flex items-center justify-center py-12 sm:py-20">
          <div className="animate-spin rounded-full h-10 w-10 sm:h-12 sm:w-12 border-b-2 border-[#4db6ac]"></div>
        </div>
      ) : filteredWorkers.length > 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6">
          {filteredWorkers.map((worker, index) => (
            <motion.div
              key={worker.id}
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: index * 0.05 }}
              className="bg-surface border border-default-token rounded-2xl p-4 sm:p-5 hover:border-[#4db6ac]/30 transition-all group relative shadow-sm"
            >
              <div className="absolute top-0 right-0 p-3 sm:p-4">
                <div className="relative dropdown-container">
                  <button
                    data-testid={`worker-menu-${worker.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setActiveDropdown(activeDropdown === worker.id ? null : worker.id);
                    }}
                    aria-label="Más opciones" className="text-zinc-500 hover:text-zinc-900 dark:hover:text-white transition-colors p-1 rounded-lg hover:bg-zinc-100 dark:hover:bg-white/5"
                  >
                    <MoreVertical className="w-4 h-4 sm:w-5 sm:h-5" />
                  </button>
                  <AnimatePresence>
                    {activeDropdown === worker.id && (
                      <motion.div 
                        initial={{ opacity: 0, scale: 0.95, y: -10 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.95, y: -10 }}
                        transition={{ duration: 0.15 }}
                        className="absolute right-0 mt-1 w-32 bg-elevated border border-default-token rounded-xl shadow-xl z-20 overflow-hidden"
                      >
                        <button 
                          onClick={(e) => {
                            e.stopPropagation();
                            setWorkerToEdit(worker);
                            setIsEditModalOpen(true);
                            setActiveDropdown(null);
                          }}
                          className="w-full text-left px-4 py-2.5 text-xs text-secondary-token hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-50 dark:hover:bg-white/5 transition-colors"
                        >
                          {t('common.edit')}
                        </button>
                        <button
                          data-testid={`worker-archive-${worker.id}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleArchive(worker.id);
                            setActiveDropdown(null);
                          }}
                          className="w-full text-left px-4 py-2.5 text-xs text-amber-600 dark:text-amber-400 hover:text-amber-700 dark:hover:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-500/10 transition-colors"
                        >
                          {t('workers.archive_action', 'Archivar')}
                        </button>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </div>

              <div className="flex items-start gap-3 sm:gap-4 mb-3 sm:mb-4">
                <div className="w-12 h-12 sm:w-16 sm:h-16 rounded-xl sm:rounded-2xl bg-elevated flex items-center justify-center text-xl sm:text-2xl font-bold accent-text border border-subtle-token shrink-0">
                  {worker.name.charAt(0)}
                </div>
                <div>
                  <h3 className="font-bold text-primary-token text-base sm:text-lg leading-tight group-hover:text-[#4db6ac] dark:group-hover:text-[#d4af37] transition-colors pr-6">
                    {worker.name}
                  </h3>
                  <p className="text-muted-token text-xs sm:text-sm font-medium mt-0.5">{worker.role}</p>
                  <div className="flex items-center gap-1.5 sm:gap-2 mt-1">
                    <span className={`w-1.5 h-1.5 sm:w-2 sm:h-2 rounded-full ${worker.status === 'active' ? 'bg-emerald-500' : 'bg-zinc-500'}`} />
                    <span className="text-[9px] sm:text-[10px] uppercase tracking-wider text-zinc-400 font-bold">
                      {worker.status === 'active' ? t('workers.active') : t('workers.inactive')}
                    </span>
                    {worker.isPendingSync && (
                      <span className="ml-2 px-1.5 py-0.5 rounded bg-orange-500/20 text-orange-500 text-[9px] font-black uppercase tracking-widest flex items-center gap-1">
                        <RefreshCw className="w-2 h-2 animate-spin" />
                        {t('workers.pending')}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="space-y-2 mb-4 sm:mb-6">
                <div className="flex items-center gap-2 sm:gap-3 text-muted-token text-xs sm:text-sm">
                  <Mail className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                  <span className="truncate">{worker.email}</span>
                </div>
                <div className="flex items-center gap-2 sm:gap-3 text-muted-token text-xs sm:text-sm">
                  <Phone className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                  <span>{worker.phone || t('workers.not_registered')}</span>
                </div>
                <div className="flex items-center gap-2 sm:gap-3 text-muted-token text-xs sm:text-sm">
                  <Calendar className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                  <span>{t('workers.joined')}: {worker.joinedAt ? new Date(worker.joinedAt).toLocaleDateString() : 'N/A'}</span>
                </div>
              </div>

              <div className="grid grid-cols-4 gap-2 pt-4 border-t border-subtle-token">
                <button 
                  onClick={() => { setSelectedWorker(worker); setActiveModal('user-profile'); }}
                  className="flex flex-col items-center gap-1.5 p-2 rounded-xl hover:bg-zinc-50 dark:hover:bg-white/5 transition-colors group/btn col-span-4 bg-gradient-to-r from-amber-500/10 to-orange-500/10 border border-amber-500/20 mb-2"
                >
                  <Star className="w-4 h-4 sm:w-5 sm:h-5 text-amber-500 dark:text-amber-400 group-hover/btn:scale-110 transition-transform" />
                  <span className="text-[10px] sm:text-xs uppercase font-black text-amber-600 dark:text-amber-500 tracking-widest">{t('workers.user_profile')}</span>
                </button>
                <button 
                  onClick={() => { setSelectedWorker(worker); setActiveModal('labor'); }}
                  className="flex flex-col items-center gap-1.5 p-2 rounded-xl hover:bg-zinc-50 dark:hover:bg-white/5 transition-colors group/btn"
                >
                  <FileSignature className="w-4 h-4 sm:w-5 sm:h-5 text-amber-500 dark:text-amber-400 group-hover/btn:scale-110 transition-transform" />
                  <span className="text-[10px] sm:text-xs uppercase font-bold text-muted-token">{t('workers.labor')}</span>
                </button>
                <button 
                  onClick={() => { setSelectedWorker(worker); setActiveModal('epp'); }}
                  className="flex flex-col items-center gap-1.5 p-2 rounded-xl hover:bg-zinc-50 dark:hover:bg-white/5 transition-colors group/btn"
                >
                  <Shield className="w-4 h-4 sm:w-5 sm:h-5 text-indigo-500 dark:text-indigo-400 group-hover/btn:scale-110 transition-transform" />
                  <span className="text-[10px] sm:text-xs uppercase font-bold text-muted-token">EPP</span>
                </button>
                <button 
                  onClick={() => { setSelectedWorker(worker); setActiveModal('docs'); }}
                  className="flex flex-col items-center gap-1.5 p-2 rounded-xl hover:bg-zinc-50 dark:hover:bg-white/5 transition-colors group/btn"
                >
                  <FileText className="w-4 h-4 sm:w-5 sm:h-5 text-amber-500 dark:text-amber-400 group-hover/btn:scale-110 transition-transform" />
                  <span className="text-[10px] sm:text-xs uppercase font-bold text-muted-token">{t('workers.docs')}</span>
                </button>
                <button 
                  onClick={() => { setSelectedWorker(worker); setActiveModal('safety-plan'); }}
                  className="flex flex-col items-center gap-1.5 p-2 rounded-xl hover:bg-zinc-50 dark:hover:bg-white/5 transition-colors group/btn"
                >
                  <BrainCircuit className="w-4 h-4 sm:w-5 sm:h-5 accent-text group-hover/btn:scale-110 transition-transform" />
                  <span className="text-[10px] sm:text-xs uppercase font-bold text-muted-token">{t('workers.plan')}</span>
                </button>
                <button 
                  onClick={() => { setSelectedWorker(worker); setActiveModal('training'); }}
                  className="flex flex-col items-center gap-1.5 p-2 rounded-xl hover:bg-zinc-50 dark:hover:bg-white/5 transition-colors group/btn"
                >
                  <GraduationCap className="w-4 h-4 sm:w-5 sm:h-5 text-indigo-500 dark:text-indigo-400 group-hover/btn:scale-110 transition-transform" />
                  <span className="text-[10px] sm:text-xs uppercase font-bold text-muted-token">{t('workers.training')}</span>
                </button>
                <button 
                  onClick={() => { setSelectedWorker(worker); setActiveModal('traceability'); }}
                  className="flex flex-col items-center gap-1.5 p-2 rounded-xl hover:bg-zinc-50 dark:hover:bg-white/5 transition-colors group/btn"
                >
                  <ShieldCheck className="w-4 h-4 sm:w-5 sm:h-5 accent-text group-hover/btn:scale-110 transition-transform" />
                  <span className="text-[10px] sm:text-xs uppercase font-bold text-muted-token">{t('workers.traceability')}</span>
                </button>
                <button 
                  onClick={() => { setSelectedWorker(worker); setActiveModal('qr'); }}
                  className="flex flex-col items-center gap-1.5 p-2 rounded-xl hover:bg-zinc-50 dark:hover:bg-white/5 transition-colors group/btn"
                >
                  <QrCode className="w-4 h-4 sm:w-5 sm:h-5 accent-text group-hover/btn:scale-110 transition-transform" />
                  <span className="text-[10px] sm:text-xs uppercase font-bold text-muted-token">QR</span>
                </button>
                <button 
                  onClick={() => { setSelectedWorker(worker); setActiveModal('access'); }}
                  className="flex flex-col items-center gap-1.5 p-2 rounded-xl hover:bg-zinc-50 dark:hover:bg-white/5 transition-colors group/btn"
                >
                  <ShieldCheck className="w-4 h-4 sm:w-5 sm:h-5 text-rose-500 dark:text-rose-400 group-hover/btn:scale-110 transition-transform" />
                  <span className="text-[10px] sm:text-xs uppercase font-bold text-muted-token">{t('workers.access')}</span>
                </button>
              </div>
            </motion.div>
          ))}
        </div>
      ) : (
        <div className="bg-surface border border-dashed border-default-token rounded-2xl sm:rounded-3xl shadow-sm">
          <EmptyState
            mascot
            title={t('workers.empty_title')}
            description={t('workers.empty_description')}
            action={{ label: t('workers.add_worker'), onClick: () => setIsAddModalOpen(true) }}
          />
        </div>
      )}

      <AnimatePresence>
        {activeModal === 'safety-plan' && selectedWorker && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setActiveModal(null)}
              className="absolute inset-0 bg-black/80 backdrop-blur-sm"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="relative bg-surface border border-default-token rounded-3xl w-full max-w-2xl max-h-[90vh] overflow-hidden flex flex-col shadow-2xl"
            >
              <div className="p-6 border-b border-subtle-token flex items-center justify-between bg-[#4db6ac]/10 dark:bg-gradient-to-r dark:from-[#d4af37]/10 dark:to-transparent shrink-0">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 bg-[#4db6ac]/20 dark:bg-[#d4af37]/20 rounded-xl flex items-center justify-center accent-text shrink-0">
                    <BrainCircuit className="w-5 h-5 sm:w-6 sm:h-6" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-lg font-black text-primary-token uppercase tracking-tight truncate">{t('workers.ai_safety_plan')}</h2>
                    <p className="text-[10px] text-muted-token font-bold uppercase tracking-widest truncate">{selectedWorker.name}</p>
                  </div>
                </div>
                <button 
                  onClick={() => setActiveModal(null)}
                  aria-label="Cerrar" className="p-2 hover:bg-zinc-200 dark:hover:bg-white/10 rounded-xl transition-colors shrink-0"
                >
                  <X className="w-5 h-5 text-muted-token hover:text-zinc-900 dark:hover:text-white" />
                </button>
              </div>
              <div className="p-6 overflow-y-auto custom-scrollbar flex-1 bg-surface">
                <PersonalizedSafetyPlan worker={{
                  id: selectedWorker.id,
                  title: selectedWorker.name,
                  description: selectedWorker.role,
                  type: 'PERSON' as any,
                  projectId: selectedProject?.id || '',
                  tags: [selectedWorker.role],
                  metadata: { role: selectedWorker.role },
                  connections: [],
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString()
                }} />
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {activeModal === 'training' && selectedWorker && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setActiveModal(null)}
              className="absolute inset-0 bg-black/80 backdrop-blur-sm"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="relative bg-surface border border-default-token rounded-3xl w-full max-w-2xl max-h-[90vh] overflow-hidden flex flex-col shadow-2xl"
            >
              <div className="p-6 border-b border-subtle-token flex items-center justify-between bg-indigo-50 dark:bg-gradient-to-r dark:from-indigo-500/10 dark:to-transparent shrink-0">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 bg-indigo-100 dark:bg-indigo-500/20 rounded-xl flex items-center justify-center text-indigo-600 dark:text-indigo-500 shrink-0">
                    <GraduationCap className="w-5 h-5 sm:w-6 sm:h-6" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-lg font-black text-primary-token uppercase tracking-tight truncate">{t('workers.ai_training')}</h2>
                    <p className="text-[10px] text-muted-token font-bold uppercase tracking-widest truncate">{selectedWorker.name}</p>
                  </div>
                </div>
                <button 
                  onClick={() => setActiveModal(null)}
                  aria-label="Cerrar" className="p-2 hover:bg-zinc-200 dark:hover:bg-white/10 rounded-xl transition-colors shrink-0"
                >
                  <X className="w-5 h-5 text-muted-token hover:text-zinc-900 dark:hover:text-white" />
                </button>
              </div>
              <div className="p-6 overflow-y-auto custom-scrollbar flex-1 bg-surface">
                <TrainingRecommendations worker={{
                  id: selectedWorker.id,
                  title: selectedWorker.name,
                  description: selectedWorker.role,
                  type: 'PERSON' as any,
                  projectId: selectedProject?.id || '',
                  tags: [selectedWorker.role],
                  metadata: { role: selectedWorker.role },
                  connections: [],
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString()
                }} />
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <AddWorkerModal 
        isOpen={isAddModalOpen} 
        onClose={() => setIsAddModalOpen(false)} 
        projectId={selectedProject?.id}
      />

      <EditWorkerModal
        isOpen={isEditModalOpen}
        onClose={() => {
          setIsEditModalOpen(false);
          setWorkerToEdit(null);
        }}
        worker={workerToEdit}
        projectId={selectedProject?.id}
      />

      <EPPModal 
        isOpen={activeModal === 'epp'} 
        onClose={() => setActiveModal(null)} 
        worker={selectedWorker}
        projectId={selectedProject?.id}
      />

      <DocsModal 
        isOpen={activeModal === 'docs'} 
        onClose={() => setActiveModal(null)} 
        worker={selectedWorker}
        projectId={selectedProject?.id}
      />

      <QRCodeModal 
        isOpen={activeModal === 'qr'} 
        onClose={() => setActiveModal(null)} 
        worker={selectedWorker}
      />

      <MassImportModal
        isOpen={isImportModalOpen}
        onClose={() => setIsImportModalOpen(false)}
        projectId={selectedProject?.id}
      />

      {selectedWorker && activeModal === 'labor' && (
        <Suspense fallback={null}>
          <LaborManagementModal
            isOpen={true}
            onClose={() => setActiveModal(null)}
            worker={selectedWorker}
          />
        </Suspense>
      )}

      <AccessControlModal
        isOpen={activeModal === 'access'}
        onClose={() => setActiveModal(null)}
        worker={selectedWorker}
        projectId={selectedProject?.id}
      />

      <TraceabilityModal
        isOpen={activeModal === 'traceability'}
        onClose={() => setActiveModal(null)}
        worker={selectedWorker}
        projectId={selectedProject?.id || null}
      />

      {selectedWorker && activeModal === 'user-profile' && (
        <UserProfileModal
          worker={selectedWorker}
          onClose={() => setActiveModal(null)}
        />
      )}
      <ConfirmDialog
        isOpen={!!archiveWorkerId}
        title={t('workers.archive_title', 'Archivar trabajador')}
        message={t('workers.archive_message', 'El trabajador se archivará y saldrá de este proyecto. Su historial de prevención se conserva por obligación legal (Ley 16.744) y su experiencia permanece en su cuenta. La información no se elimina.')}
        confirmLabel={t('workers.archive_action', 'Archivar')}
        onConfirm={doArchiveWorker}
        onCancel={() => setArchiveWorkerId(null)}
      />
    </div>
  );
}
