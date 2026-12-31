// Praeventio Guard — Fase F.6 page wrapper.
//
// Modo Sin Señal para Inspecciones (offline-first daily ops).
// P42-01: renders real checklist items from `LAUNCH_INSPECTION_TEMPLATES`
// (`offlineInspectionService.ts`), captures per-item responses via the
// offline-first observation pipeline (`itemId`), and validates required items
// via `validateSession` before allowing completion.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ClipboardCheck,
  WifiOff,
  Wifi,
  Plus,
  X,
  CheckCircle2,
  Clock,
  Camera,
  MapPin,
  FileText,
  AlertTriangle,
  CloudOff,
} from 'lucide-react';
import { useProject } from '../contexts/ProjectContext';
import { useRiskEngine } from '../hooks/useRiskEngine';
import type { RiskNode } from '../types';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from '../services/zettelkasten/canonicalKindAlias';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import {
  useInspections,
  startInspection as startInspectionAPI,
  addObservation as addObservationAPI,
  completeInspection as completeInspectionAPI,
  type InspectionRecord,
  type InspectionObservationRecord,
  type InspectionStatusAPI,
} from '../hooks/useOfflineInspections';
import {
  LAUNCH_INSPECTION_TEMPLATES,
  getInspectionTemplate,
  validateSession,
  type InspectionSession,
} from '../services/inspections/offlineInspectionService';
import { randomId } from '../utils/randomId';
import { logger } from '../utils/logger';
import { auth } from '../services/firebase';
import {
  MAX_OBSERVATION_ATTEMPTS,
  acquireFlushLock,
  clearOutboxForOtherUsers,
  enqueueCompletion,
  enqueueInspectionStart,
  enqueueObservation,
  listPendingCompletions,
  listPendingInspections,
  listPendingObservations,
  markCompletionFailed,
  markCompletionSynced,
  markInspectionFailed,
  markInspectionSynced,
  markObservationFailed,
  markObservationPhotoUploaded,
  markObservationSynced,
  rekeyObservation,
  releaseFlushLock,
  retryCompletion,
  retryObservation,
  type PendingCompletion,
  type PendingInspection,
  type PendingObservation,
} from '../services/inspections/inspectionOutbox';
import { uploadInspectionPhoto } from '../services/inspections/inspectionPhotoUpload';
import { errorCodeOf, humanErrorMessage } from '../lib/humanError';

const ALREADY_COMPLETED_NOTICE =
  'La inspección ya fue cerrada en el servidor; esta observación no se envió. Revisar con el supervisor.';

function isDeadLetterRow(row: {
  status: string;
  deadLetterAt?: number;
  attempts: number;
}): boolean {
  return (
    row.status === 'dead' ||
    row.deadLetterAt !== undefined ||
    row.attempts >= MAX_OBSERVATION_ATTEMPTS
  );
}

// ────────────────────────────────────────────────────────────────────────
// Static visual helpers
// ────────────────────────────────────────────────────────────────────────

const STATUS_META: Record<
  InspectionStatusAPI,
  { label: string; color: string; bg: string; icon: typeof Clock }
> = {
  in_progress: {
    label: 'En curso',
    color: 'text-amber-600 dark:text-amber-400',
    bg: 'bg-amber-500/10 border-amber-500/30',
    icon: Clock,
  },
  completed: {
    label: 'Completada',
    color: 'text-emerald-600 dark:text-emerald-400',
    bg: 'bg-emerald-500/10 border-emerald-500/30',
    icon: CheckCircle2,
  },
};

const FILTER_OPTIONS: { value: InspectionStatusAPI | 'all'; label: string }[] = [
  { value: 'in_progress', label: 'En curso' },
  { value: 'completed', label: 'Completadas' },
  { value: 'all', label: 'Todas' },
];

function templateLabel(templateId: string): string {
  const known = getInspectionTemplate(templateId);
  if (known) return known.title;
  return templateId;
}

function formatDate(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('es-CL', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

// ────────────────────────────────────────────────────────────────────────
// Page
// ────────────────────────────────────────────────────────────────────────

export interface OfflineInspectionZkSummary {
  total: number;
  inspections: number;
  checklists: number;
  findingsEpp: number;
}

const OFFLINE_INSPECTION_KINDS = new Set([
  'inspection-pre-task',
  'inspection-equipment',
  'inspection-area',
  'kpi-cumplimiento-inspecciones',
]);

const OFFLINE_CHECKLIST_KINDS = new Set([
  'check-list-pre-uso',
  'check-list-cinco-pasos',
  'ats-analisis-trabajo-seguro',
]);

const OFFLINE_FINDING_EPP_KINDS = new Set([
  'iper-finding',
  'audit-finding',
  'epp-inspection',
  'epp-non-compliance-detected',
]);

export function summarizeOfflineInspectionZkNodes(
  nodes: ReadonlyArray<RiskNode>,
  projectId?: string,
): OfflineInspectionZkSummary {
  let inspections = 0;
  let checklists = 0;
  let findingsEpp = 0;

  for (const node of nodes) {
    if (projectId && node.projectId !== projectId) continue;
    const rawKind =
      resolveEffectiveCanonicalKind(
        typeof node.metadata?.canonicalKind === 'string' ? node.metadata.canonicalKind : undefined,
        typeof node.metadata?.flowStage === 'string' ? node.metadata.flowStage : undefined,
      ) ?? (typeof node.metadata?.sourceType === 'string' ? node.metadata.sourceType : undefined);
    if (!rawKind) continue;
    const kind = resolveCanonicalKind(rawKind);
    if (OFFLINE_INSPECTION_KINDS.has(kind)) {
      inspections += 1;
    } else if (OFFLINE_CHECKLIST_KINDS.has(kind)) {
      checklists += 1;
    } else if (OFFLINE_FINDING_EPP_KINDS.has(kind)) {
      findingsEpp += 1;
    }
  }

  return {
    total: inspections + checklists + findingsEpp,
    inspections,
    checklists,
    findingsEpp,
  };
}

export function OfflineInspection() {
  const { t } = useTranslation();
  const { selectedProject } = useProject();
  const isOnline = useOnlineStatus();
  const projectId = selectedProject?.id ?? null;
  const { nodes: zkNodes = [] } = useRiskEngine();
  const offlineZkSummary = useMemo(
    () => summarizeOfflineInspectionZkNodes(zkNodes, projectId ?? undefined),
    [zkNodes, projectId],
  );

  const [statusFilter, setStatusFilter] = useState<InspectionStatusAPI | 'all'>(
    'in_progress',
  );
  const [showNewModal, setShowNewModal] = useState(false);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(
    LAUNCH_INSPECTION_TEMPLATES[0].id,
  );
  const [detailId, setDetailId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const [optimistic, setOptimistic] = useState<InspectionRecord[]>([]);

  const [pendingInspections, setPendingInspections] = useState<
    PendingInspection[]
  >([]);
  const [pendingObservations, setPendingObservations] = useState<
    PendingObservation[]
  >([]);
  const [pendingCompletions, setPendingCompletions] = useState<
    PendingCompletion[]
  >([]);

  const resp = useInspections(projectId, { status: statusFilter });

  const callerUid = auth.currentUser?.uid;
  const refreshOutbox = useCallback(async () => {
    try {
      const [insps, obs, comps] = await Promise.all([
        listPendingInspections(callerUid),
        listPendingObservations(undefined, callerUid),
        listPendingCompletions(callerUid),
      ]);
      setPendingInspections(insps);
      setPendingObservations(obs);
      setPendingCompletions(comps);
    } catch (err) {
      logger.warn('offlineInspection.outbox.read_failed', err);
    }
  }, [callerUid]);

  useEffect(() => {
    void refreshOutbox();
  }, [refreshOutbox, resp.data]);

  useEffect(() => {
    if (!callerUid) return;
    void clearOutboxForOtherUsers(callerUid).then((removed) => {
      if (removed > 0) {
        logger.info('offlineInspection.outbox.cross_user_purged', {
          uid: callerUid,
          removed,
        });
        void refreshOutbox();
      }
    });
  }, [callerUid, refreshOutbox]);

  // P42-02 flush order:
  //   1. pendingInspections (starts) → parent doc must exist on server first.
  //   2. pendingObservations (observations) → must land BEFORE completion so
  //      the server does not reject them with 409 inspection_already_completed.
  //   3. pendingCompletions (completions) → only for inspections whose start
  //      is synced and that have no remaining unsynced observations.
  const flushOutbox = useCallback(async () => {
    if (!isOnline) return;
    if (!acquireFlushLock()) return;
    try {
      const [insps, obs, comps] = await Promise.all([
        listPendingInspections(callerUid),
        listPendingObservations(undefined, callerUid),
        listPendingCompletions(callerUid),
      ]);
      const syncedInspectionIds = new Set<string>();
      for (const insp of insps) {
        try {
          await startInspectionAPI(insp.projectId, {
            id: insp.id,
            templateId: insp.templateId,
            responsibleUid: insp.responsibleUid,
            startedAt: insp.startedAt,
          });
          await markInspectionSynced(insp.id);
          syncedInspectionIds.add(insp.id);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await markInspectionFailed(insp.id, msg);
          logger.warn('offlineInspection.outbox.start.flush_failed', err);
        }
      }
      const pendingInspectionIdSet = new Set(insps.map((i) => i.id));
      const unsyncedObsByInspection = new Set<string>();
      const nowMs = Date.now();
      for (const ob of obs) {
        if (ob.syncedAt) continue;
        if (isDeadLetterRow(ob)) {
          unsyncedObsByInspection.add(ob.inspectionId);
          continue;
        }
        if (typeof ob.nextAttemptAt === 'number' && ob.nextAttemptAt > nowMs) {
          unsyncedObsByInspection.add(ob.inspectionId);
          continue;
        }
        if (
          pendingInspectionIdSet.has(ob.inspectionId) &&
          !syncedInspectionIds.has(ob.inspectionId)
        ) {
          unsyncedObsByInspection.add(ob.inspectionId);
          logger.info(
            'offlineInspection.outbox.observation.deferred_parent_pending',
            { inspectionId: ob.inspectionId, observationId: ob.observationId },
          );
          continue;
        }
        try {
          let photoPath = ob.photoUploadedPath ?? ob.photoStoragePath;
          if (ob.photoBlob && !ob.photoUploadedPath) {
            const uploaded = await uploadInspectionPhoto({
              projectId: ob.projectId,
              inspectionId: ob.inspectionId,
              observationId: ob.observationId,
              blob: ob.photoBlob,
            });
            photoPath = uploaded.path;
            await markObservationPhotoUploaded(ob.observationId, uploaded);
          }

          await addObservationAPI(ob.projectId, ob.inspectionId, {
            observationId: ob.observationId,
            ...(ob.itemId !== undefined ? { itemId: ob.itemId } : {}),
            ...(ob.checklistAnswer !== undefined
              ? { checklistAnswer: ob.checklistAnswer }
              : {}),
            ...(ob.notes !== undefined ? { notes: ob.notes } : {}),
            ...(photoPath !== undefined
              ? { photoStoragePath: photoPath }
              : {}),
            ...(ob.locationLatLng !== undefined
              ? { locationLatLng: ob.locationLatLng }
              : {}),
            recordedAt: ob.recordedAt,
          });
          await markObservationSynced(ob.observationId);
        } catch (err) {
          unsyncedObsByInspection.add(ob.inspectionId);
          const code = errorCodeOf(err);
          const msg = humanErrorMessage(err);
          if (code === 'observation_id_conflict') {
            await rekeyObservation(ob.observationId, randomId());
          } else if (code === 'inspection_already_completed') {
            await markObservationFailed(
              ob.observationId,
              'inspection_already_completed',
              { deadLetter: true },
            );
          } else {
            await markObservationFailed(ob.observationId, msg);
          }
          logger.warn(
            'offlineInspection.outbox.observation.flush_failed',
            err,
          );
        }
      }

      // 3. Flush queued completions only when parent start & observations are synced.
      for (const comp of comps) {
        if (comp.syncedAt) continue;
        if (isDeadLetterRow(comp)) continue;
        if (typeof comp.nextAttemptAt === 'number' && comp.nextAttemptAt > nowMs) {
          continue;
        }
        if (
          pendingInspectionIdSet.has(comp.inspectionId) &&
          !syncedInspectionIds.has(comp.inspectionId)
        ) {
          logger.info(
            'offlineInspection.outbox.completion.deferred_parent_pending',
            { inspectionId: comp.inspectionId },
          );
          continue;
        }
        if (unsyncedObsByInspection.has(comp.inspectionId)) {
          logger.info(
            'offlineInspection.outbox.completion.deferred_observations_pending',
            { inspectionId: comp.inspectionId },
          );
          continue;
        }
        try {
          await completeInspectionAPI(
            comp.projectId,
            comp.inspectionId,
            comp.completedAt,
          );
          await markCompletionSynced(comp.id);
        } catch (err) {
          const code = errorCodeOf(err);
          if (code === 'inspection_already_completed') {
            await markCompletionSynced(comp.id);
          } else if (code === 'incomplete_checklist') {
            // P42-01: server rejected incomplete checklist — dead-letter so it
            // stays visible & retryable once required items are answered.
            await markCompletionFailed(comp.id, 'incomplete_checklist', {
              deadLetter: true,
            });
          } else {
            const msg = humanErrorMessage(err);
            await markCompletionFailed(comp.id, msg);
          }
          logger.warn(
            'offlineInspection.outbox.completion.flush_failed',
            err,
          );
        }
      }

      await refreshOutbox();
      resp.refetch?.();
    } finally {
      releaseFlushLock();
    }
  }, [isOnline, refreshOutbox, resp, callerUid]);

  useEffect(() => {
    if (isOnline) void flushOutbox();
  }, [isOnline, flushOutbox]);

  const inspections: InspectionRecord[] = useMemo(() => {
    const server = resp.data?.inspections ?? [];
    const seen = new Set(server.map((i) => i.id));
    const merged: InspectionRecord[] = [...server];
    for (const opt of optimistic) {
      if (!seen.has(opt.id)) merged.push(opt);
    }
    return merged;
  }, [resp.data, optimistic]);

  const detail = useMemo(
    () => inspections.find((i) => i.id === detailId) ?? null,
    [inspections, detailId],
  );

  const pendingInspectionIds = useMemo(
    () => new Set(pendingInspections.map((p) => p.id)),
    [pendingInspections],
  );

  const pendingCompletionIds = useMemo(
    () => new Set(pendingCompletions.map((c) => c.inspectionId)),
    [pendingCompletions],
  );

  const handleStartInspection = async () => {
    if (!projectId) return;
    setCreating(true);
    setCreateError(null);
    try {
      const sessionId = randomId();
      const callerUid = auth.currentUser?.uid;
      if (!callerUid) {
        throw new Error(
          t(
            'inspections.start.error.not_signed_in',
            'Debes iniciar sesión antes de iniciar una inspección.',
          ) as string,
        );
      }
      const startedAt = new Date().toISOString();
      const payload = {
        id: sessionId,
        templateId: selectedTemplateId,
        responsibleUid: callerUid,
        startedAt,
      } as const;

      await enqueueInspectionStart({
        id: sessionId,
        projectId,
        templateId: selectedTemplateId,
        responsibleUid: callerUid,
        ownerUid: callerUid,
        startedAt,
      });

      const optimisticRecord: InspectionRecord = {
        id: sessionId,
        templateId: selectedTemplateId,
        responsibleUid: callerUid,
        status: 'in_progress',
        startedAt,
        startedBy: callerUid,
        observations: [],
      };
      setOptimistic((prev) =>
        prev.some((p) => p.id === sessionId) ? prev : [...prev, optimisticRecord],
      );

      let networkOk = false;
      try {
        await startInspectionAPI(projectId, payload);
        networkOk = true;
        await markInspectionSynced(sessionId);
      } catch (netErr) {
        const msg = netErr instanceof Error ? netErr.message : String(netErr);
        await markInspectionFailed(sessionId, msg);
        logger.warn('offlineInspection.start.queued_locally', { msg });
      }

      await refreshOutbox();
      setShowNewModal(false);
      if (statusFilter === 'completed') {
        setStatusFilter('in_progress');
      }
      setDetailId(sessionId);
      if (networkOk) resp.refetch?.();
      logger.info('offlineInspection.start.ok', {
        sessionId,
        templateId: selectedTemplateId,
        synced: networkOk,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setCreateError(msg);
      logger.error('offlineInspection.start.failed', err);
    } finally {
      setCreating(false);
    }
  };

  if (!selectedProject) {
    return (
      <div
        className="flex-1 w-full p-4 sm:p-6 max-w-5xl mx-auto"
        data-testid="offline-inspection-page-empty"
      >
        <div className="rounded-2xl border border-default-token bg-surface p-8 text-center">
          <ClipboardCheck
            className="w-12 h-12 mx-auto mb-4 text-secondary-token"
            aria-hidden="true"
          />
          <h1 className="text-lg font-black text-primary-token uppercase tracking-tight">
            {t('inspections.page.title', 'Inspecciones')}
          </h1>
          <p className="mt-2 text-sm text-secondary-token">
            {t(
              'inspections.page.selectProject',
              'Selecciona un proyecto para iniciar inspecciones de terreno.',
            )}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="flex-1 w-full p-4 sm:p-6 max-w-5xl mx-auto space-y-4"
      data-testid="offline-inspection-page"
    >
      <header className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-blue-500/10 text-blue-500 flex items-center justify-center border border-blue-500/20">
          <ClipboardCheck className="w-5 h-5" aria-hidden="true" />
        </div>
        <div>
          <h1 className="text-lg font-black text-primary-token uppercase tracking-tight">
            {t('inspections.page.title', 'Inspecciones')}
          </h1>
          <p className="text-xs text-secondary-token">
            {t(
              'inspections.page.subtitle',
              'Modo sin señal — los hallazgos se capturan localmente y se sincronizan al volver la red.',
            )}
          </p>
        </div>
        <span
          className={
            isOnline
              ? 'ml-auto flex items-center gap-1 text-[11px] font-bold uppercase tracking-widest text-emerald-600 dark:text-emerald-400'
              : 'ml-auto flex items-center gap-1 text-[11px] font-bold uppercase tracking-widest text-amber-600 dark:text-amber-400'
          }
          data-testid="offline-inspection-offline-chip"
          title={
            isOnline
              ? 'Online — los cambios se sincronizan al instante.'
              : 'Sin señal — los hallazgos se guardan localmente y se sincronizan al reconectar.'
          }
        >
          {isOnline ? (
            <Wifi className="w-3 h-3" aria-hidden="true" />
          ) : (
            <WifiOff className="w-3 h-3" aria-hidden="true" />
          )}
          {isOnline
            ? t('inspections.chip.online', 'Online — sync activo')
            : t('inspections.chip.offline', 'Sin señal — sync diferido')}
        </span>
      </header>

      {offlineZkSummary.total > 0 && (
        <div
          data-testid="offline-inspection-zk-summary"
          className="flex flex-wrap items-center gap-2 rounded-2xl border border-default-token bg-surface px-4 py-2.5 text-xs text-primary-token"
        >
          <span className="font-semibold">
            Contexto ZK Inspecciones ({offlineZkSummary.total})
          </span>
          {offlineZkSummary.inspections > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Inspecciones/KPI: {offlineZkSummary.inspections}
            </span>
          )}
          {offlineZkSummary.checklists > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Checklists/ATS: {offlineZkSummary.checklists}
            </span>
          )}
          {offlineZkSummary.findingsEpp > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Hallazgos/EPP: {offlineZkSummary.findingsEpp}
            </span>
          )}
        </div>
      )}

      <div
        className="flex flex-wrap items-center gap-2 rounded-2xl border border-default-token bg-surface p-3"
        data-testid="offline-inspection-toolbar"
      >
        <div className="flex flex-wrap gap-1">
          {FILTER_OPTIONS.map((opt) => {
            const active = statusFilter === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => setStatusFilter(opt.value)}
                className={
                  active
                    ? 'px-3 py-1.5 rounded-full text-xs font-bold uppercase tracking-wide bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30'
                    : 'px-3 py-1.5 rounded-full text-xs font-bold uppercase tracking-wide bg-surface-alt text-secondary-token border border-default-token hover:border-blue-500/30'
                }
                data-testid={`offline-inspection-filter-${opt.value}`}
                aria-pressed={active}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => {
            setShowNewModal(true);
            setCreateError(null);
          }}
          className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold uppercase tracking-wide bg-blue-500 text-white border border-blue-500 hover:bg-blue-600"
          data-testid="offline-inspection-new-btn"
        >
          <Plus className="w-3 h-3" aria-hidden="true" />
          {t('inspections.cta.new', 'Nueva inspección')}
        </button>
      </div>

      {resp.loading && (
        <div
          className="rounded-2xl border border-default-token bg-surface p-6 text-center text-sm text-secondary-token"
          data-testid="offline-inspection-loading"
        >
          {t('common.loading', 'Cargando…')}
        </div>
      )}

      {resp.error && !resp.loading && (
        <div
          className="rounded-2xl border border-rose-500/20 bg-rose-500/5 p-4 text-sm text-rose-600 dark:text-rose-400 flex items-start gap-2"
          data-testid="offline-inspection-error"
          role="alert"
        >
          <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" aria-hidden="true" />
          <span>
            {t(
              'inspections.page.error',
              'No se pudieron cargar las inspecciones: {{msg}}',
              { msg: resp.error.message },
            )}
          </span>
        </div>
      )}

      {!resp.loading && !resp.error && inspections.length === 0 && (
        <div
          className="rounded-2xl border border-default-token bg-surface p-8 text-center"
          data-testid="offline-inspection-empty"
        >
          <ClipboardCheck
            className="w-10 h-10 mx-auto mb-3 text-secondary-token"
            aria-hidden="true"
          />
          <p className="text-sm text-secondary-token">
            {t(
              'inspections.page.empty',
              'No hay inspecciones en este estado. Inicia una nueva con el botón "Nueva inspección".',
            )}
          </p>
        </div>
      )}

      {!resp.loading && !resp.error && inspections.length > 0 && (
        <ul
          className="space-y-2"
          data-testid="offline-inspection-list"
        >
          {inspections.map((insp) => {
            const meta = STATUS_META[insp.status];
            const Icon = meta.icon;
            const isPendingSync =
              pendingInspectionIds.has(insp.id) || pendingCompletionIds.has(insp.id);
            return (
              <li
                key={insp.id}
                className="rounded-2xl border border-default-token bg-surface p-4 hover:border-blue-500/30 cursor-pointer transition-colors"
                onClick={() => setDetailId(insp.id)}
                data-testid={`offline-inspection-card-${insp.id}`}
              >
                <div className="flex items-start gap-3">
                  <div
                    className={`flex-shrink-0 w-9 h-9 rounded-lg flex items-center justify-center border ${meta.bg}`}
                  >
                    <Icon
                      className={`w-4 h-4 ${meta.color}`}
                      aria-hidden="true"
                    />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="text-sm font-bold text-primary-token truncate">
                        {templateLabel(insp.templateId)}
                      </h3>
                      <span
                        className={`text-[10px] font-bold uppercase tracking-widest ${meta.color}`}
                      >
                        {meta.label}
                      </span>
                      {isPendingSync && (
                        <span
                          className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-widest text-amber-600 dark:text-amber-400 border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 rounded-full"
                          data-testid={`offline-inspection-card-${insp.id}-pending-badge`}
                          title="Esta inspección aún no se ha sincronizado con el servidor."
                        >
                          <CloudOff className="w-3 h-3" aria-hidden="true" />
                          {t(
                            'inspections.card.pendingSync',
                            'Pendiente sincronizar',
                          )}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex items-center gap-3 text-xs text-secondary-token">
                      <span>
                        {t('inspections.card.started', 'Iniciada')}: {formatDate(insp.startedAt)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span data-testid={`offline-inspection-card-${insp.id}-obs-count`}>
                        {t(
                          'inspections.card.observations',
                          '{{count}} observaciones',
                          { count: insp.observations.length },
                        )}
                      </span>
                    </div>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {showNewModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          data-testid="offline-inspection-new-modal"
        >
          <div className="w-full max-w-md rounded-2xl bg-surface border border-default-token p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-black text-primary-token uppercase tracking-tight">
                {t('inspections.modal.new.title', 'Nueva inspección')}
              </h2>
              <button
                type="button"
                onClick={() => setShowNewModal(false)}
                className="text-secondary-token hover:text-primary-token"
                aria-label="Cerrar"
                data-testid="offline-inspection-new-modal-close"
              >
                <X className="w-5 h-5" aria-hidden="true" />
              </button>
            </div>
            <p className="text-xs text-secondary-token">
              {t(
                'inspections.modal.new.help',
                'Selecciona el checklist a usar. Puedes agregar observaciones aunque no tengas señal.',
              )}
            </p>
            <div className="space-y-2">
              <label className="block text-xs font-bold uppercase tracking-wide text-secondary-token">
                {t('inspections.modal.new.template', 'Checklist')}
              </label>
              <select
                value={selectedTemplateId}
                onChange={(e) => setSelectedTemplateId(e.target.value)}
                className="w-full rounded-lg border border-default-token bg-surface-alt px-3 py-2 text-sm text-primary-token"
                data-testid="offline-inspection-new-template-select"
              >
                {LAUNCH_INSPECTION_TEMPLATES.map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>
                    {tpl.title} ({tpl.items.length} ítems)
                  </option>
                ))}
              </select>
            </div>
            {createError && (
              <div
                className="rounded-lg border border-rose-500/20 bg-rose-500/5 px-3 py-2 text-xs text-rose-600 dark:text-rose-400"
                role="alert"
              >
                {humanErrorMessage(createError)}
              </div>
            )}
            <div className="flex items-center gap-2 justify-end">
              <button
                type="button"
                onClick={() => setShowNewModal(false)}
                className="px-3 py-1.5 rounded-full text-xs font-bold uppercase tracking-wide border border-default-token text-secondary-token"
              >
                {t('common.cancel', 'Cancelar')}
              </button>
              <button
                type="button"
                onClick={handleStartInspection}
                disabled={creating}
                className="px-3 py-1.5 rounded-full text-xs font-bold uppercase tracking-wide bg-blue-500 text-white disabled:opacity-50"
                data-testid="offline-inspection-new-confirm"
              >
                {creating
                  ? t('common.starting', 'Iniciando…')
                  : t('inspections.modal.new.confirm', 'Iniciar inspección')}
              </button>
            </div>
          </div>
        </div>
      )}

      {detail && projectId && (
        <InspectionDetailModal
          inspection={detail}
          projectId={projectId}
          callerUid={callerUid}
          isStartPending={pendingInspectionIds.has(detail.id)}
          pendingObservations={pendingObservations.filter(
            (o) => o.inspectionId === detail.id,
          )}
          pendingCompletion={
            pendingCompletions.find((c) => c.inspectionId === detail.id) ?? null
          }
          isOnline={isOnline}
          onClose={() => setDetailId(null)}
          onRefetch={() => resp.refetch?.()}
          onOutboxChange={refreshOutbox}
          onRetryFlush={() => void flushOutbox()}
          onObservationAdded={(observation) => {
            setOptimistic((prev) => {
              const existing = prev.find((p) => p.id === detail.id);
              if (existing) {
                return prev.map((p) =>
                  p.id === detail.id
                    ? { ...p, observations: [...p.observations, observation] }
                    : p,
                );
              }
              return [
                ...prev,
                { ...detail, observations: [...detail.observations, observation] },
              ];
            });
          }}
        />
      )}
    </div>
  );
}

// ────────────────────────────────────────────────────────────────────────
// InspectionDetailModal
// ────────────────────────────────────────────────────────────────────────

interface InspectionDetailModalProps {
  inspection: InspectionRecord;
  projectId: string;
  callerUid: string | undefined;
  isStartPending?: boolean;
  pendingObservations: PendingObservation[];
  pendingCompletion?: PendingCompletion | null;
  isOnline: boolean;
  onClose: () => void;
  onRefetch: () => void;
  onOutboxChange: () => void | Promise<void>;
  onRetryFlush: () => void;
  onObservationAdded: (observation: InspectionObservationRecord) => void;
}

const CHECKLIST_ANSWERS: Array<{ value: 'yes' | 'no' | 'na'; label: string }> = [
  { value: 'yes', label: 'Sí' },
  { value: 'no', label: 'No' },
  { value: 'na', label: 'N/A' },
];

function InspectionDetailModal({
  inspection,
  projectId,
  callerUid,
  isStartPending = false,
  pendingObservations,
  pendingCompletion = null,
  isOnline,
  onClose,
  onRefetch,
  onOutboxChange,
  onRetryFlush,
  onObservationAdded,
}: InspectionDetailModalProps) {
  const { t } = useTranslation();
  const [notes, setNotes] = useState('');
  const [photoName, setPhotoName] = useState<string | null>(null);
  const [photoBlob, setPhotoBlob] = useState<Blob | null>(null);
  const [photoUploadState, setPhotoUploadState] = useState<
    'idle' | 'uploading' | 'uploaded' | 'error'
  >('idle');
  const [photoUploadError, setPhotoUploadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savingItemId, setSavingItemId] = useState<string | null>(null);
  const [completing, setCompleting] = useState(false);
  const [completionQueued, setCompletionQueued] = useState(false);
  const [incompleteNotice, setIncompleteNotice] = useState<string | null>(null);
  const [obsError, setObsError] = useState<string | null>(null);
  const [localAnswered, setLocalAnswered] = useState<Record<string, 'yes' | 'no' | 'na'>>({});

  const isCompleted = inspection.status === 'completed';
  const pendingCount = pendingObservations.length;
  const deadLetterObservations = pendingObservations.filter(isDeadLetterRow);
  const allPendingAreDeadLetter =
    pendingCount > 0 && deadLetterObservations.length === pendingCount;
  const completionBlocked =
    saving || savingItemId !== null || pendingCount > 0 || isStartPending;
  const showCompletionQueued = completionQueued || pendingCompletion !== null;
  const completionIsDeadLetter =
    pendingCompletion !== null && isDeadLetterRow(pendingCompletion);

  // P42-01: resolve canonical template & validate required items via validateSession.
  const template = useMemo(
    () => getInspectionTemplate(inspection.templateId),
    [inspection.templateId],
  );

  const answeredItemIds = useMemo(() => {
    const ids = new Set<string>();
    for (const o of inspection.observations) {
      if (typeof o.itemId === 'string' && o.itemId.length > 0) ids.add(o.itemId);
    }
    for (const o of pendingObservations) {
      if (typeof o.itemId === 'string' && o.itemId.length > 0) ids.add(o.itemId);
    }
    for (const id of Object.keys(localAnswered)) {
      ids.add(id);
    }
    return ids;
  }, [inspection.observations, pendingObservations, localAnswered]);

  // P42-01: answers already persisted (server rows + pending outbox rows) so a
  // reopened inspection shows the real yes/no/na instead of an unselected row.
  const persistedAnswerByItem = useMemo(() => {
    const map: Record<string, 'yes' | 'no' | 'na'> = {};
    for (const o of inspection.observations) {
      if (
        typeof o.itemId === 'string' &&
        o.itemId.length > 0 &&
        (o.checklistAnswer === 'yes' ||
          o.checklistAnswer === 'no' ||
          o.checklistAnswer === 'na')
      ) {
        map[o.itemId] = o.checklistAnswer;
      }
    }
    for (const o of pendingObservations) {
      if (
        typeof o.itemId === 'string' &&
        o.itemId.length > 0 &&
        o.itemId !== undefined &&
        (o as { checklistAnswer?: unknown }).checklistAnswer !== undefined &&
        ['yes', 'no', 'na'].includes(
          (o as { checklistAnswer?: string }).checklistAnswer as string,
        )
      ) {
        map[o.itemId] = (o as { checklistAnswer: 'yes' | 'no' | 'na' })
          .checklistAnswer;
      }
    }
    return map;
  }, [inspection.observations, pendingObservations]);

  const answerFor = (itemId: string): 'yes' | 'no' | 'na' | undefined =>
    localAnswered[itemId] ?? persistedAnswerByItem[itemId];

  const checklistValidation = useMemo(() => {
    if (!template) return { valid: true, missingRequired: [] as string[] };
    const session: InspectionSession = {
      id: inspection.id,
      templateId: inspection.templateId,
      projectId,
      workerUid: inspection.responsibleUid,
      startedAt: Date.parse(inspection.startedAt) || 0,
      syncStatus: 'draft',
      observations: Array.from(answeredItemIds).map((itemId) => ({
        itemId,
        response: {
          kind: 'yes_no' as const,
          value: localAnswered[itemId] ?? persistedAnswerByItem[itemId] ?? 'yes',
        },
      })),
    };
    return validateSession(session, template);
  }, [
    template,
    inspection.id,
    inspection.templateId,
    inspection.responsibleUid,
    inspection.startedAt,
    projectId,
    answeredItemIds,
    localAnswered,
    persistedAnswerByItem,
  ]);

  const handleAnswerChecklistItem = async (
    itemId: string,
    itemLabel: string,
    answer: 'yes' | 'no' | 'na',
  ) => {
    if (isCompleted || savingItemId !== null) return;
    setSavingItemId(itemId);
    setObsError(null);
    setIncompleteNotice(null);
    const answerLabel =
      CHECKLIST_ANSWERS.find((a) => a.value === answer)?.label ?? answer;
    const observationId = randomId();
    const recordedAt = new Date().toISOString();
    const itemNotes = `${itemLabel}: ${answerLabel}`;
    try {
      await enqueueObservation({
        observationId,
        inspectionId: inspection.id,
        projectId,
        itemId,
        checklistAnswer: answer,
        ...(callerUid !== undefined ? { ownerUid: callerUid } : {}),
        notes: itemNotes,
        recordedAt,
      });
      setLocalAnswered((prev) => ({ ...prev, [itemId]: answer }));
      await onOutboxChange();

      const saved = await addObservationAPI(projectId, inspection.id, {
        observationId,
        itemId,
        checklistAnswer: answer,
        notes: itemNotes,
        recordedAt,
      });
      await markObservationSynced(observationId);
      await onOutboxChange();
      onObservationAdded(saved);
      onRefetch();
    } catch (err) {
      const code = errorCodeOf(err);
      if (code === 'inspection_already_completed') {
        await markObservationFailed(
          observationId,
          'inspection_already_completed',
          { deadLetter: true },
        );
        setObsError(ALREADY_COMPLETED_NOTICE);
      } else {
        const msg = humanErrorMessage(err);
        await markObservationFailed(observationId, msg);
      }
      await onOutboxChange();
      logger.warn('offlineInspection.checklistItem.queued_or_failed', err);
    } finally {
      setSavingItemId(null);
    }
  };

  const handleRetryDeadLetter = async (observationId: string) => {
    await retryObservation(observationId);
    await onOutboxChange();
    onRetryFlush();
  };

  const handleRetryCompletion = async () => {
    await retryCompletion(inspection.id);
    await onOutboxChange();
    onRetryFlush();
  };

  const handleAddObservation = async () => {
    const trimmedNotes = notes.trim();
    if (!trimmedNotes && !photoBlob) {
      setObsError(
        t(
          'inspections.detail.obs.emptyError',
          'Agrega una nota o foto antes de guardar.',
        ) as string,
      );
      return;
    }
    setSaving(true);
    setObsError(null);
    setPhotoUploadError(null);
    let observationId = randomId();
    const recordedAt = new Date().toISOString();
    try {
      await enqueueObservation({
        observationId,
        inspectionId: inspection.id,
        projectId,
        ...(callerUid !== undefined ? { ownerUid: callerUid } : {}),
        ...(trimmedNotes ? { notes: trimmedNotes } : {}),
        ...(photoBlob
          ? {
              photoBlob,
              photoContentType: photoBlob.type || undefined,
              photoSize: photoBlob.size,
            }
          : {}),
        recordedAt,
      });
      await onOutboxChange();

      let uploadedPhotoPath: string | undefined;
      let uploadedPhotoMeta:
        | { path: string; size: number; contentType: string }
        | undefined;
      if (photoBlob) {
        setPhotoUploadState('uploading');
        try {
          const uploaded = await uploadInspectionPhoto({
            projectId,
            inspectionId: inspection.id,
            observationId,
            blob: photoBlob,
          });
          uploadedPhotoPath = uploaded.path;
          uploadedPhotoMeta = uploaded;
          await markObservationPhotoUploaded(observationId, uploaded);
          setPhotoUploadState('uploaded');
        } catch (uploadErr) {
          const msg =
            uploadErr instanceof Error ? uploadErr.message : String(uploadErr);
          await markObservationFailed(observationId, msg);
          await onOutboxChange();
          setPhotoUploadState('error');
          setPhotoUploadError(msg);
          logger.warn('offlineInspection.photo.upload_failed', uploadErr);
          return;
        }
      }

      const payload = {
        observationId,
        ...(trimmedNotes ? { notes: trimmedNotes } : {}),
        ...(uploadedPhotoPath !== undefined
          ? { photoStoragePath: uploadedPhotoPath }
          : {}),
        recordedAt,
      };

      let attempt = 0;
      let lastError: unknown = null;
      let success: InspectionObservationRecord | null = null;
      while (attempt < 3 && !success) {
        try {
          const result = await addObservationAPI(projectId, inspection.id, {
            ...payload,
            observationId,
          });
          success = result;
        } catch (err) {
          lastError = err;
          if (errorCodeOf(err) === 'observation_id_conflict') {
            const fresh = randomId();
            await rekeyObservation(observationId, fresh);
            observationId = fresh;
            attempt++;
            continue;
          }
          throw err;
        }
      }
      if (!success) {
        throw lastError instanceof Error
          ? lastError
          : new Error('observation_failed');
      }

      if (uploadedPhotoMeta) {
        await markObservationSynced(observationId, uploadedPhotoMeta);
      } else {
        await markObservationSynced(observationId);
      }
      await onOutboxChange();
      onObservationAdded(success);
      setNotes('');
      setPhotoName(null);
      setPhotoBlob(null);
      onRefetch();
    } catch (err) {
      const code = errorCodeOf(err);
      if (code === 'inspection_already_completed') {
        await markObservationFailed(
          observationId,
          'inspection_already_completed',
          { deadLetter: true },
        );
        await onOutboxChange();
        setObsError(ALREADY_COMPLETED_NOTICE);
      } else {
        const msg = humanErrorMessage(err);
        await markObservationFailed(observationId, msg);
        await onOutboxChange();
        setObsError(msg);
      }
      logger.error('offlineInspection.observation.failed', err);
    } finally {
      setSaving(false);
    }
  };

  // P42-01 + P42-02: validate required checklist items BEFORE enqueueing or
  // calling completeInspectionAPI. Never close modal on incomplete checklist.
  const handleComplete = async () => {
    if (completionBlocked) return;
    if (!checklistValidation.valid) {
      setIncompleteNotice(
        `Checklist incompleto: faltan ${checklistValidation.missingRequired.length} ítems obligatorios por responder antes de cerrar la inspección.`,
      );
      return;
    }
    setCompleting(true);
    setObsError(null);
    setIncompleteNotice(null);
    const completedAt = new Date().toISOString();
    try {
      await enqueueCompletion({
        id: inspection.id,
        projectId,
        inspectionId: inspection.id,
        ...(callerUid !== undefined ? { ownerUid: callerUid } : {}),
        completedAt,
      });
      await onOutboxChange();

      await completeInspectionAPI(projectId, inspection.id, completedAt);
      await markCompletionSynced(inspection.id);
      await onOutboxChange();
      setCompletionQueued(false);
      onRefetch();
      onClose();
      logger.info('offlineInspection.complete.ok', { id: inspection.id });
    } catch (err) {
      const code = errorCodeOf(err);
      if (code === 'inspection_already_completed') {
        await markCompletionSynced(inspection.id);
        await onOutboxChange();
        setCompletionQueued(false);
        onRefetch();
        onClose();
        return;
      }
      if (code === 'incomplete_checklist') {
        await markCompletionFailed(inspection.id, 'incomplete_checklist', {
          deadLetter: true,
        });
        await onOutboxChange();
        setIncompleteNotice(
          'El servidor rechazó el cierre porque faltan ítems obligatorios del checklist. Respóndelos y vuelve a intentar.',
        );
        return;
      }
      const msg = humanErrorMessage(err);
      await markCompletionFailed(inspection.id, msg);
      await onOutboxChange();
      setCompletionQueued(true);
      logger.warn('offlineInspection.complete.queued_offline', {
        id: inspection.id,
        msg,
      });
    } finally {
      setCompleting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      data-testid="offline-inspection-detail-modal"
    >
      <div className="w-full max-w-xl rounded-2xl bg-surface border border-default-token p-5 space-y-4 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-black text-primary-token uppercase tracking-tight">
              {templateLabel(inspection.templateId)}
            </h2>
            <p className="text-xs text-secondary-token">
              {t('inspections.card.started', 'Iniciada')}: {formatDate(inspection.startedAt)}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-secondary-token hover:text-primary-token"
            aria-label="Cerrar"
            data-testid="offline-inspection-detail-close"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {/* P42-01: Real checklist items for known templates */}
        {template && (
          <div
            className="space-y-2 rounded-xl border border-default-token bg-surface-alt p-3"
            data-testid="offline-inspection-checklist"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-bold uppercase tracking-wide text-secondary-token">
                {`Ítems del checklist (${template.items.length - checklistValidation.missingRequired.length}/${template.items.length})`}
              </h3>
              {!checklistValidation.valid && !isCompleted && (
                <span className="text-[10px] font-bold uppercase tracking-wider text-amber-600 dark:text-amber-400">
                  {`Faltan ${checklistValidation.missingRequired.length} obligatorios`}
                </span>
              )}
            </div>
            <ul className="space-y-1.5">
              {template.items.map((item) => {
                const answered = answeredItemIds.has(item.id);
                const selectedVal = answerFor(item.id);
                return (
                  <li
                    key={item.id}
                    data-testid={`offline-inspection-item-${item.id}`}
                    className="rounded-lg border border-default-token bg-surface p-2.5 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                  >
                    <div className="flex items-start gap-2 min-w-0">
                      {answered && (
                        <CheckCircle2
                          className="w-3.5 h-3.5 text-emerald-500 shrink-0 mt-0.5"
                          aria-hidden="true"
                        />
                      )}
                      <span className="text-primary-token">
                        {item.label}
                        {item.required && (
                          <span className="ml-1 text-[10px] font-bold text-rose-500">
                            *
                          </span>
                        )}
                      </span>
                    </div>
                    {!isCompleted && (
                      <div className="flex items-center gap-1 shrink-0">
                        {CHECKLIST_ANSWERS.map((ans) => (
                          <button
                            key={ans.value}
                            type="button"
                            disabled={savingItemId !== null}
                            onClick={() =>
                              void handleAnswerChecklistItem(
                                item.id,
                                item.label,
                                ans.value,
                              )
                            }
                            data-testid={`offline-inspection-item-${item.id}-${ans.value}`}
                            className={`px-2 py-1 rounded text-[11px] font-bold border transition-colors ${
                              selectedVal === ans.value
                                ? 'bg-blue-500 text-white border-blue-500'
                                : 'bg-surface-alt text-secondary-token border-default-token hover:border-blue-500/40'
                            }`}
                          >
                            {ans.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {/* Observations list */}
        <div className="space-y-2">
          <h3 className="text-xs font-bold uppercase tracking-wide text-secondary-token">
            {t(
              'inspections.detail.obs.list',
              'Observaciones ({{count}})',
              { count: inspection.observations.length },
            )}
          </h3>
          {inspection.observations.length === 0 ? (
            <p
              className="text-xs text-secondary-token italic"
              data-testid="offline-inspection-detail-obs-empty"
            >
              {t(
                'inspections.detail.obs.empty.list',
                'Sin observaciones aún.',
              )}
            </p>
          ) : (
            <ul className="space-y-1.5">
              {inspection.observations.map((obs) => (
                <li
                  key={obs.observationId}
                  className="rounded-lg border border-default-token bg-surface-alt p-3 text-xs space-y-1"
                  data-testid={`offline-inspection-detail-obs-${obs.observationId}`}
                >
                  <div className="flex items-center gap-1.5 text-secondary-token">
                    <Clock className="w-3 h-3" aria-hidden="true" />
                    <span>{formatDate(obs.recordedAt)}</span>
                  </div>
                  {obs.notes && (
                    <div className="flex items-start gap-1.5 text-primary-token">
                      <FileText
                        className="w-3 h-3 mt-0.5 flex-shrink-0"
                        aria-hidden="true"
                      />
                      <span className="break-words">{obs.notes}</span>
                    </div>
                  )}
                  {obs.photoStoragePath && (
                    <div className="flex items-center gap-1.5 text-secondary-token">
                      <Camera className="w-3 h-3 flex-shrink-0" aria-hidden="true" />
                      <span className="truncate">{obs.photoStoragePath}</span>
                      <span className="ml-auto shrink-0 rounded-full bg-emerald-500/10 border border-emerald-500/30 px-1.5 py-0.5 text-[10px] font-bold text-emerald-600 dark:text-emerald-400">
                        {t('inspections.detail.photo.uploaded', 'Subida')}
                      </span>
                    </div>
                  )}
                  {obs.locationLatLng && (
                    <div className="flex items-center gap-1.5 text-secondary-token">
                      <MapPin className="w-3 h-3" aria-hidden="true" />
                      <span>
                        {obs.locationLatLng.lat.toFixed(4)},{' '}
                        {obs.locationLatLng.lng.toFixed(4)}
                      </span>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* P42-06: Supervisable dead-letter observations */}
        {deadLetterObservations.length > 0 && (
          <div
            className="rounded-xl border border-rose-500/30 bg-rose-500/5 p-3 space-y-2"
            role="alert"
            data-testid="offline-inspection-dead-letter-list"
          >
            <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-rose-600 dark:text-rose-400">
              <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>
                {`Observaciones retenidas sin enviar (${deadLetterObservations.length})`}
              </span>
            </div>
            <ul className="space-y-1.5">
              {deadLetterObservations.map((ob) => {
                const isAlreadyClosed =
                  ob.lastError === 'inspection_already_completed';
                return (
                  <li
                    key={ob.observationId}
                    className="flex items-start justify-between gap-2 rounded-lg border border-rose-500/20 bg-surface p-2.5 text-xs"
                    data-testid={`offline-inspection-dead-letter-${ob.observationId}`}
                  >
                    <div className="space-y-0.5 min-w-0">
                      {ob.notes && (
                        <p className="font-medium text-primary-token truncate">
                          {ob.notes}
                        </p>
                      )}
                      <p className="text-rose-600 dark:text-rose-400">
                        {isAlreadyClosed
                          ? ALREADY_COMPLETED_NOTICE
                          : humanErrorMessage(
                              ob.lastError ??
                                'No se pudo sincronizar esta observación tras varios intentos.',
                            )}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleRetryDeadLetter(ob.observationId)}
                      className="shrink-0 px-2.5 py-1 rounded-full text-[11px] font-bold uppercase tracking-wide bg-rose-500 text-white hover:bg-rose-600"
                      data-testid={`offline-inspection-retry-${ob.observationId}`}
                    >
                      {t('common.retry', 'Reintentar')}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {/* Add observation form (only when in_progress) */}
        {!isCompleted && (
          <div
            className="space-y-2 rounded-xl border border-blue-500/20 bg-blue-500/5 p-3"
            data-testid="offline-inspection-detail-add-form"
          >
            <h3 className="text-xs font-bold uppercase tracking-wide text-blue-700 dark:text-blue-300">
              {t('inspections.detail.obs.add', 'Agregar observación')}
            </h3>
            <label className="block text-[11px] text-secondary-token">
              {t('inspections.detail.obs.notes', 'Nota')}
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={3}
                placeholder={t(
                  'inspections.detail.obs.placeholder',
                  'Describe el hallazgo…',
                ) as string}
                className="mt-1 w-full rounded-lg border border-default-token bg-surface px-3 py-2 text-sm text-primary-token"
                data-testid="offline-inspection-detail-notes"
              />
            </label>
            <label className="block text-[11px] text-secondary-token">
              {t('inspections.detail.obs.photo', 'Foto (opcional)')}
              <input
                type="file"
                accept="image/*"
                capture="environment"
                onChange={(e) => {
                  const f = e.target.files?.[0] ?? null;
                  setPhotoName(f ? f.name : null);
                  setPhotoBlob(f);
                  setPhotoUploadState('idle');
                  setPhotoUploadError(null);
                }}
                className="mt-1 block w-full text-xs text-secondary-token"
                data-testid="offline-inspection-detail-photo"
              />
              {photoName && (
                <span className="mt-1 inline-block text-[11px] text-blue-600 dark:text-blue-400">
                  {photoName}
                </span>
              )}
            </label>
            {photoUploadState === 'uploading' && (
              <div
                className="rounded-lg border border-blue-500/20 bg-blue-500/10 px-3 py-1.5 text-xs text-blue-700 dark:text-blue-300"
                role="status"
                data-testid="offline-inspection-photo-status"
              >
                {t('inspections.detail.photo.uploading', 'Subiendo foto…')}
              </div>
            )}
            {photoUploadState === 'uploaded' && (
              <div
                className="rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-700 dark:text-emerald-300"
                role="status"
                data-testid="offline-inspection-photo-status"
              >
                {t('inspections.detail.photo.uploaded', 'Foto subida')}
              </div>
            )}
            {photoUploadState === 'error' && photoUploadError && (
              <div
                className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
                role="alert"
                data-testid="offline-inspection-photo-status"
              >
                {t(
                  'inspections.detail.photo.uploadError',
                  'Error al subir la foto — se reintentará al reconectar: {{msg}}',
                  { msg: humanErrorMessage(photoUploadError) },
                )}
              </div>
            )}
            {obsError && (
              <div
                className="rounded-lg border border-rose-500/20 bg-rose-500/5 px-3 py-2 text-xs text-rose-600 dark:text-rose-400"
                role="alert"
                data-testid="offline-inspection-detail-error"
              >
                {humanErrorMessage(obsError)}
              </div>
            )}
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={handleAddObservation}
                disabled={saving}
                className="px-3 py-1.5 rounded-full text-xs font-bold uppercase tracking-wide bg-blue-500 text-white disabled:opacity-50"
                data-testid="offline-inspection-detail-save-obs"
              >
                {saving
                  ? t('common.saving', 'Guardando…')
                  : t('inspections.detail.obs.save', 'Guardar observación')}
              </button>
            </div>
          </div>
        )}

        {/* P42-01: Incomplete checklist alert (never closes modal silently) */}
        {!isCompleted && incompleteNotice && (
          <div
            className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 flex items-start gap-2 text-xs text-rose-600 dark:text-rose-300"
            role="alert"
            data-testid="offline-inspection-incomplete-alert"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{incompleteNotice}</span>
          </div>
        )}

        {/* P42-02: Queued completion banner */}
        {!isCompleted && showCompletionQueued && (
          <div
            className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 flex items-center justify-between gap-2 text-xs text-amber-700 dark:text-amber-300"
            role="status"
            data-testid="offline-inspection-complete-queued"
          >
            <div className="flex items-center gap-2">
              <CloudOff className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>
                {completionIsDeadLetter
                  ? pendingCompletion?.lastError === 'incomplete_checklist'
                    ? 'El servidor rechazó el cierre por checklist incompleto. Completa los ítems obligatorios y reintenta.'
                    : 'El cierre no pudo sincronizarse tras varios intentos. Reintenta cuando tengas señal.'
                  : 'Cierre en cola — se enviará al reconectar.'}
              </span>
            </div>
            {completionIsDeadLetter && (
              <button
                type="button"
                onClick={() => void handleRetryCompletion()}
                className="shrink-0 px-2.5 py-1 rounded-full text-[11px] font-bold uppercase tracking-wide bg-amber-600 text-white hover:bg-amber-500"
                data-testid="offline-inspection-retry-completion"
              >
                {t('common.retry', 'Reintentar')}
              </button>
            )}
          </div>
        )}

        {/* Complete action */}
        {!isCompleted && (
          <div className="pt-2 border-t border-default-token flex items-center justify-between gap-2">
            <p className="text-[11px] text-secondary-token">
              {isStartPending
                ? 'La inspección aún no se ha sincronizado con el servidor — espera o reconecta antes de cerrar.'
                : allPendingAreDeadLetter
                ? `Hay ${deadLetterObservations.length} observación(es) retenida(s) con error; reinténtalas o revísalas antes de cerrar.`
                : completionBlocked && pendingCount > 0
                ? t(
                    'inspections.detail.complete.syncing',
                    'Sincronizando {{count}} observaciones… espera antes de cerrar.',
                    { count: pendingCount },
                  )
                : completionBlocked
                ? t(
                    'inspections.detail.complete.saving',
                    'Guardando observación… espera antes de cerrar.',
                  )
                : t(
                    'inspections.detail.complete.hint',
                    'Cierra la inspección cuando termines de capturar observaciones.',
                  )}
            </p>
            <button
              type="button"
              onClick={handleComplete}
              disabled={completing || completionBlocked}
              className="px-3 py-1.5 rounded-full text-xs font-bold uppercase tracking-wide bg-emerald-500 text-white disabled:opacity-50"
              data-testid="offline-inspection-detail-complete"
              title={
                completionBlocked
                  ? 'Hay cambios pendientes de sincronizar — espera o reconecta antes de cerrar.'
                  : undefined
              }
            >
              {completing
                ? t('common.completing', 'Cerrando…')
                : t('inspections.detail.complete.cta', 'Cerrar inspección')}
            </button>
          </div>
        )}
        {!isCompleted && pendingCount > 0 && !isOnline && (
          <div
            className="text-[11px] text-amber-600 dark:text-amber-400 inline-flex items-center gap-1 -mt-1"
            data-testid="offline-inspection-detail-pending-notice"
          >
            <WifiOff className="w-3 h-3" aria-hidden="true" />
            <span>
              {t(
                'inspections.detail.complete.pendingOffline',
                'Sin señal — las observaciones se sincronizarán al reconectar.',
              )}
            </span>
          </div>
        )}

        {isCompleted && inspection.completedAt && (
          <div
            className="pt-2 border-t border-default-token text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5"
            data-testid="offline-inspection-detail-completed-stamp"
          >
            <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
            <span>
              {t('inspections.detail.completed.at', 'Completada el')}:{' '}
              {formatDate(inspection.completedAt)}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

export default OfflineInspection;
