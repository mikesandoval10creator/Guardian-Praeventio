// Praeventio Guard — Fase F.6 page wrapper.
//
// Modo Sin Señal para Inspecciones (offline-first daily ops). Distinto
// del SOS de emergencia: aquí el inspector/supervisor ejecuta su
// inspección de terreno COMPLETA sin conexión:
//   - Captura observaciones (texto + foto) localmente.
//   - El servicio puro (`offlineInspectionService`) es determinístico
//     y no toca IndexedDB ni el FS — esta page es el adapter UI.
//   - El sync hacia el endpoint `/api/sprint-k/:projectId/inspections`
//     ocurre cuando la red vuelve. El servidor de-dup por id /
//     observationId, así que los retries del offline queue son seguros.
//
// Filosofía Praeventio:
//   - Detección Predictiva: hallazgos en terreno no se pierden por
//     falta de señal.
//   - Respuesta Adaptativa: el supervisor decide cuándo cierra la
//     sesión y cuándo agrega más observaciones.
//   - Consolidación: una vez sincronizada, la inspección queda como
//     nodo auditable y feedea Acciones Correctivas / SIF / lecciones.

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
import { randomId } from '../utils/randomId';
import { logger } from '../utils/logger';
import { auth } from '../services/firebase';
import {
  MAX_OBSERVATION_ATTEMPTS,
  acquireFlushLock,
  clearOutboxForOtherUsers,
  enqueueInspectionStart,
  enqueueObservation,
  listPendingInspections,
  listPendingObservations,
  markInspectionFailed,
  markInspectionSynced,
  markObservationFailed,
  markObservationPhotoUploaded,
  markObservationSynced,
  rekeyObservation,
  releaseFlushLock,
  retryObservation,
  type PendingInspection,
  type PendingObservation,
} from '../services/inspections/inspectionOutbox';
import { uploadInspectionPhoto } from '../services/inspections/inspectionPhotoUpload';
import { errorCodeOf, humanErrorMessage } from '../lib/humanError';

const ALREADY_COMPLETED_NOTICE =
  'La inspección ya fue cerrada en el servidor; esta observación no se envió. Revisar con el supervisor.';

function isDeadLetterObservation(ob: PendingObservation): boolean {
  return (
    ob.status === 'dead' ||
    ob.deadLetterAt !== undefined ||
    ob.attempts >= MAX_OBSERVATION_ATTEMPTS
  );
}


// ────────────────────────────────────────────────────────────────────────
// Hard-coded checklist templates (Sprint F.6 launch set).
//
// We keep these inline rather than fetching from Firestore because the
// templates are stable across tenants (ISO 45001 + DS 594 inspections
// don't vary per faena) and inlining means the page renders the picker
// even when the device is offline at first paint — which is the whole
// point of the offline-first surface. A future sprint can add a
// tenant-level override layer if a faena needs custom items.
// ────────────────────────────────────────────────────────────────────────

interface ChecklistTemplate {
  id: string;
  title: string;
  itemCount: number;
}

const LAUNCH_TEMPLATES: ChecklistTemplate[] = [
  { id: 'tpl_altura_v1', title: 'Inspección Trabajo en Altura', itemCount: 8 },
  { id: 'tpl_loto_v1', title: 'Inspección LOTO / Bloqueo', itemCount: 6 },
  { id: 'tpl_caliente_v1', title: 'Trabajo en Caliente', itemCount: 7 },
  { id: 'tpl_confinado_v1', title: 'Espacios Confinados', itemCount: 9 },
  { id: 'tpl_epp_v1', title: 'EPP — Recorrido General', itemCount: 5 },
  { id: 'tpl_orden_aseo_v1', title: 'Orden y Aseo (5S)', itemCount: 6 },
];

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
  const known = LAUNCH_TEMPLATES.find((t) => t.id === templateId);
  if (known) return known.title;
  // Unknown template (created by a tenant override or legacy data) —
  // show the raw id so it's still identifiable in the list.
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

export function OfflineInspection() {
  const { t } = useTranslation();
  const { selectedProject } = useProject();
  const isOnline = useOnlineStatus();
  const projectId = selectedProject?.id ?? null;

  const [statusFilter, setStatusFilter] = useState<InspectionStatusAPI | 'all'>(
    'in_progress',
  );
  const [showNewModal, setShowNewModal] = useState(false);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(
    LAUNCH_TEMPLATES[0].id,
  );
  const [detailId, setDetailId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Codex PR #322 P2 #1: optimistic update — we keep a tiny in-memory
  // list of inspections we started locally that the server hasn't
  // confirmed yet (or that fall outside the current filter selection).
  // They merge with `resp.data.inspections` so the inspector sees their
  // freshly started session immediately, regardless of which toolbar
  // filter is selected.
  const [optimistic, setOptimistic] = useState<InspectionRecord[]>([]);

  // Codex PR #322 P1 #3: pending outbox rows (inspections + observations
  // that haven't synced yet) so the UI can render a "Pendiente
  // sincronizar" badge AND so the completion button can be gated
  // against unsynced observations (P2 #4).
  const [pendingInspections, setPendingInspections] = useState<
    PendingInspection[]
  >([]);
  const [pendingObservations, setPendingObservations] = useState<
    PendingObservation[]
  >([]);

  // Single hook call — we use a single status param (or 'all') instead
  // of fanning out like CorrectiveActions, because inspections have
  // only two states and the most common view is "En curso" alone.
  const resp = useInspections(projectId, { status: statusFilter });

  // Codex round 2: scope outbox reads to the current signed-in uid so a
  // queue inherited from a different account on a shared device (kiosks,
  // shared tablets) is invisible until that user signs back in.
  const callerUid = auth.currentUser?.uid;
  const refreshOutbox = useCallback(async () => {
    try {
      const [insps, obs] = await Promise.all([
        listPendingInspections(callerUid),
        listPendingObservations(undefined, callerUid),
      ]);
      setPendingInspections(insps);
      setPendingObservations(obs);
    } catch (err) {
      logger.warn('offlineInspection.outbox.read_failed', err);
    }
  }, [callerUid]);

  // Initial outbox load + refresh whenever the server list refreshes
  // (so a newly-synced row stops showing the pending badge).
  useEffect(() => {
    void refreshOutbox();
  }, [refreshOutbox, resp.data]);

  // Codex round 2: when a new user signs in on a shared device, purge
  // any rows still tagged with a different ownerUid. We only run this
  // once per uid change (guarded by the effect dependency) so the
  // current user's freshly enqueued items are never touched.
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

  // Codex PR #322 P1 #3 (flush trigger): on every transition into
  // online (or on mount when already online) we attempt to flush
  // pending starts + observations. The server endpoints are idempotent
  // by id / observationId, so safe to retry. We never block the UI on
  // the flush — failures stay in the outbox for the next attempt.
  //
  // Codex round 2 hardening: the in-flight guard is now the
  // module-scoped `acquireFlushLock()` (was a component-scoped
  // useRef). StrictMode double mount, HMR remount, route remount, or a
  // second tab on the same device can no longer race two flushes in
  // parallel — the second caller bails. We also serialize POSTs (no
  // Promise.all) because the server transaction on observations
  // serializes server-side anyway; firing 20 POSTs in parallel just
  // creates 20 retries on Firestore contention without any latency win
  // on a flaky 4G uplink. Finally, observations whose parent inspection
  // is still in the `pending` queue are SKIPPED in this pass — posting
  // them now would 404 because the parent doc doesn't exist yet. They
  // get retried on the next pass after the parent syncs.
  const flushOutbox = useCallback(async () => {
    if (!isOnline) return;
    if (!acquireFlushLock()) return; // another flush is already running.
    try {
      const [insps, obs] = await Promise.all([
        listPendingInspections(callerUid),
        listPendingObservations(undefined, callerUid),
      ]);
      // Track which inspection ids successfully synced in THIS pass —
      // observations attached to a still-pending parent will be skipped
      // and retried after the next reconnect.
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
      const nowMs = Date.now();
      for (const ob of obs) {
        if (ob.syncedAt) continue;
        // P42-06: skip dead-letter rows and rows still within exponential backoff.
        if (isDeadLetterObservation(ob)) continue;
        if (typeof ob.nextAttemptAt === 'number' && ob.nextAttemptAt > nowMs) {
          continue;
        }
        // Skip observations whose parent inspection is still pending
        // AND failed to sync in this same pass — posting them now
        // would 404 (inspection_not_found). They stay in pending state
        // for the next reconnect cycle.
        if (
          pendingInspectionIdSet.has(ob.inspectionId) &&
          !syncedInspectionIds.has(ob.inspectionId)
        ) {
          logger.info(
            'offlineInspection.outbox.observation.deferred_parent_pending',
            { inspectionId: ob.inspectionId, observationId: ob.observationId },
          );
          continue;
        }
        try {
          // P42-03: upload captured photo bytes BEFORE posting the observation.
          // If the photo was already uploaded (photoUploadedPath), do not re-upload.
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
          const code = errorCodeOf(err);
          const msg = humanErrorMessage(err);
          // P42-06: detect 409 conflicts by structured API code (not regex on humanized copy).
          if (code === 'observation_id_conflict') {
            await rekeyObservation(ob.observationId, randomId());
          } else if (code === 'inspection_already_completed') {
            // No server endpoint reopens a completed inspection: dead-letter for supervisor review.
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
    // Codex PR #322 P2 #1: merge optimistic local-only inspections
    // (de-duplicate by id so a server confirmation replaces the
    // optimistic row instead of doubling it). Local optimistic rows
    // are shown REGARDLESS of statusFilter so the inspector always
    // sees "the session I just started" even from the Completadas tab.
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

  const handleStartInspection = async () => {
    if (!projectId) return;
    setCreating(true);
    setCreateError(null);
    try {
      const sessionId = randomId();
      // Codex PR #322 P2 #3: use the actual signed-in caller as the
      // responsibleUid (was hard-coded to 'self', which broke any
      // downstream assignment / filtering logic). If no user is
      // signed in we surface a clear error rather than silently
      // persisting a bogus uid.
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

      // Codex PR #322 P1 #3: enqueue in the outbox FIRST so the local
      // session exists immediately even if the network call below
      // fails. The server endpoint is idempotent by id, so retrying
      // later with the same payload is safe.
      //
      // Codex round 2: tag the row with `ownerUid` so a different user
      // on a shared device cannot accidentally flush this session under
      // their bearer token.
      await enqueueInspectionStart({
        id: sessionId,
        projectId,
        templateId: selectedTemplateId,
        responsibleUid: callerUid,
        ownerUid: callerUid,
        startedAt,
      });

      // Codex PR #322 P2 #1: optimistic local session, visible even
      // when the toolbar filter excludes in_progress. The server
      // confirmation will simply replace this row on next refetch.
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
        // Offline (or server error) — keep the outbox row in pending
        // state. The auto-flush on next `online` event will retry.
        const msg = netErr instanceof Error ? netErr.message : String(netErr);
        await markInspectionFailed(sessionId, msg);
        logger.warn('offlineInspection.start.queued_locally', { msg });
      }

      await refreshOutbox();
      setShowNewModal(false);
      // Switch to a filter that contains the new session so the
      // detail modal opens against a row that's actually visible in
      // the underlying list (otherwise toggling between completedas/
      // todas would hide it).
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
      {/* Header with the OFFLINE chip — this is the value prop of F.6.
          The chip is rendered ALWAYS (not just when offline) so the
          inspector immediately sees the badge as a contract: "you can
          work here without signal." */}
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

      {/* Filter toolbar + Nueva inspección CTA */}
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

      {/* Loading / error / list */}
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
            const isPendingSync = pendingInspectionIds.has(insp.id);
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

      {/* Modal: Nueva inspección — template picker */}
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
                {LAUNCH_TEMPLATES.map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>
                    {tpl.title} ({tpl.itemCount} ítems)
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

      {/* Modal: detalle de inspección — lista de observaciones + form */}
      {detail && projectId && (
        <InspectionDetailModal
          inspection={detail}
          projectId={projectId}
          callerUid={callerUid}
          pendingObservations={pendingObservations.filter(
            (o) => o.inspectionId === detail.id,
          )}
          isOnline={isOnline}
          onClose={() => setDetailId(null)}
          onRefetch={() => resp.refetch?.()}
          onOutboxChange={refreshOutbox}
          onRetryFlush={() => void flushOutbox()}
          onObservationAdded={(observation) => {
            // Codex PR #322 P2 #1 (detail flavor): optimistically push
            // the newly captured observation into the same in-memory
            // record we render, so the count + list update instantly
            // without waiting for the server refetch round-trip.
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
  /**
   * Codex round 2: the currently signed-in uid, used to tag enqueued
   * observations with `ownerUid` so a multi-user device can't flush
   * the wrong user's queue. Undefined when no user is signed in (the
   * page hides the detail in that case, but the prop is optional for
   * test stubs that don't initialise auth).
   */
  callerUid: string | undefined;
  /**
   * Pending (un-synced) observations for THIS inspection, sourced from
   * the local outbox. Used to gate the Completar button (P2 #4) and to
   * surface a "Sincronizando N observaciones..." hint.
   */
  pendingObservations: PendingObservation[];
  isOnline: boolean;
  onClose: () => void;
  onRefetch: () => void;
  onOutboxChange: () => void | Promise<void>;
  onRetryFlush: () => void;
  onObservationAdded: (observation: InspectionObservationRecord) => void;
}

function InspectionDetailModal({
  inspection,
  projectId,
  callerUid,
  pendingObservations,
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
  const [completing, setCompleting] = useState(false);
  const [obsError, setObsError] = useState<string | null>(null);

  const isCompleted = inspection.status === 'completed';
  // Codex PR #322 P2 #4: completion is gated against (a) the in-flight
  // observation save (so a click that races the save doesn't lose the
  // note), AND (b) any un-synced rows in the outbox (otherwise the
  // server marks the inspection completed before the queue flushes,
  // and subsequent observation POSTs are rejected with
  // inspection_already_completed → silent data loss).
  const pendingCount = pendingObservations.length;
  const deadLetterObservations = pendingObservations.filter(isDeadLetterObservation);
  const allPendingAreDeadLetter =
    pendingCount > 0 && deadLetterObservations.length === pendingCount;
  const completionBlocked = saving || pendingCount > 0;

  const handleRetryDeadLetter = async (observationId: string) => {
    await retryObservation(observationId);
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
      // P42-03 + Codex PR #322 P1 #3: persist the observation AND raw photo
      // Blob in IndexedDB first so offline capture never loses image bytes.
      // Never send the raw client file name as `photoStoragePath`.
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

      // P42-03: upload photo bytes to Storage BEFORE posting the observation.
      // If upload fails (e.g., offline), keep the row pending with its Blob so
      // flushOutbox retries automatically when connectivity returns.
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

      // Codex PR #322 P2 #2 + P42-06: 409 observation_id_conflict is detected
      // by structured `errorCodeOf(err)` (never regex on humanized copy) and
      // retried with a fresh UUID, bounded to 3 attempts.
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

  const handleComplete = async () => {
    // Defense-in-depth — the button is disabled but a programmatic
    // dispatch (or a stale render) shouldn't bypass the guard.
    if (completionBlocked) return;
    setCompleting(true);
    try {
      await completeInspectionAPI(projectId, inspection.id);
      onRefetch();
      onClose();
      logger.info('offlineInspection.complete.ok', { id: inspection.id });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setObsError(msg);
      logger.error('offlineInspection.complete.failed', err);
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

        {/* P42-06: Supervisable dead-letter observations requiring manual retry or supervisor review */}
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
              {/*
                `capture="environment"` opens the rear camera on mobile —
                P42-03 keeps the actual File/Blob in state and IndexedDB and
                uploads it to project-scoped Firebase Storage before POSTing.
              */}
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

        {/* Complete action */}
        {!isCompleted && (
          <div className="pt-2 border-t border-default-token flex items-center justify-between gap-2">
            <p className="text-[11px] text-secondary-token">
              {allPendingAreDeadLetter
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
                  ? 'Hay observaciones sin sincronizar — espera o reconecta antes de cerrar.'
                  : undefined
              }
            >
              {completing
                ? t('common.completing', 'Cerrando…')
                : t('inspections.detail.complete.cta', 'Cerrar inspección')}
            </button>
          </div>
        )}
        {/* Offline notice when there are pending obs (helps the inspector
            understand why the close button is disabled). */}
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
