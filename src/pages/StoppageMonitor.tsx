// Praeventio Guard — Sprint K wire UI vidas críticas: StoppageMonitor.
//
// 2026-05-22: cierra el gap del plan §Sprint K wire UI restante. El
// service `stoppageEngine` + `stoppageFirestoreAdapter` + el card
// `StoppageSummaryCard` existían pero NO había page que los wireara.
//
// Esta page expone `/stoppages` con:
//   1. Card-resumen (StoppageSummaryCard) computado en vivo desde la
//      lista actual (`summarize()` del engine).
//   2. Lista de paralizaciones activas + pending_resumption.
//   3. Form para declarar una nueva paralización (con role-gate del
//      engine — el form llama directo a `declareStoppage` puro).
//   4. Acción rápida para marcar precondiciones cumplidas + transicionar
//      a 'resumed' cuando todas están fulfilled.
//
// Persistencia: `subscribeStoppages` (Firestore live).
// Privacy + auditoría: cada acción graba uid + timestamp.
//
// Vidas críticas: la paralización es un acto JURÍDICO; el sistema
// **no automatiza** la reanudación — exige verificación de cada
// precondición declarada al momento del stop-work.

import { useState, useEffect, useMemo, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  OctagonAlert,
  PauseCircle,
  CheckCircle2,
  Plus,
  Loader2,
  AlertTriangle,
  ShieldCheck,
} from 'lucide-react';

import { useFirebase } from '../contexts/FirebaseContext';
import { useProject } from '../contexts/ProjectContext';
import { StoppageSummaryCard } from '../components/stoppage/StoppageSummaryCard';
import { StoppageResumeModal } from '../components/stoppage/StoppageResumeModal';
import {
  isApproverRole,
  summarize,
  type Stoppage,
  type StoppageCategory,
  type StoppageScope,
} from '../services/stoppage/stoppageEngine';
import {
  saveStoppage,
  updateStoppageStatus,
  subscribeActiveStoppages,
} from '../services/stoppage/stoppageStore';
import {
  declareStoppageApi,
  markStoppagePreconditionFulfilledApi,
} from '../hooks/useStoppage';
import { logger } from '../utils/logger';
import { humanErrorMessage } from '../lib/humanError';
import { useRiskEngine } from '../hooks/useRiskEngine';
import type { RiskNode } from '../types';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from '../services/zettelkasten/canonicalKindAlias';

export interface StoppageZkSummary {
  orders: number;
  resumptions: number;
  total: number;
}

export function summarizeStoppageZkNodes(
  nodes: readonly RiskNode[],
  projectId?: string | null,
): StoppageZkSummary {
  let orders = 0;
  let resumptions = 0;
  for (const node of nodes) {
    if (projectId && node.projectId !== projectId) continue;
    const effective = resolveEffectiveCanonicalKind(
      node.metadata?.canonicalKind,
      node.metadata?.flowStage,
    );
    const rawKind = effective ??
      (typeof node.metadata?.sourceType === 'string'
        ? node.metadata.sourceType
        : undefined);
    const resolved = rawKind ? resolveCanonicalKind(rawKind) : null;
    if (!resolved) continue;
    if (resolved === 'orden-paralizacion' || resolved === 'stop-work-issued') {
      orders += 1;
    } else if (resolved === 'levantamiento-paralizacion' || resolved === 'stop-work-lifted') {
      resumptions += 1;
    }
  }
  return { orders, resumptions, total: orders + resumptions };
}


// Plan 2026-05-23 §Fase B.6 — i18n sweep. Strings derivados via t() con
// fallback Spanish (que sigue siendo el default visible si no hay locale
// override). Sirve de template para las 11 pages Sprint K restantes.

export function StoppageMonitor() {
  const { t } = useTranslation();
  const navigate = useNavigate();

  const CATEGORY_LABELS: Record<StoppageCategory, string> = {
    incidente_grave: t('stoppages.category.incidente_grave', 'Incidente grave'),
    hallazgo_critico: t('stoppages.category.hallazgo_critico', 'Hallazgo crítico'),
    condicion_climatica: t('stoppages.category.condicion_climatica', 'Condición climática'),
    falla_equipo_critico: t('stoppages.category.falla_equipo_critico', 'Falla equipo crítico'),
    observacion_fiscalizador: t('stoppages.category.observacion_fiscalizador', 'Observación fiscalizador'),
    falta_supervision: t('stoppages.category.falta_supervision', 'Falta supervisión'),
    detencion_voluntaria: t('stoppages.category.detencion_voluntaria', 'Detención voluntaria (stop-work)'),
  };

  const SCOPE_LABELS: Record<StoppageScope, string> = {
    project: t('stoppages.scope.project', 'Todo el proyecto'),
    zone: t('stoppages.scope.zone', 'Zona'),
    task: t('stoppages.scope.task', 'Tarea'),
    equipment: t('stoppages.scope.equipment', 'Equipo'),
  };

  const DEFAULT_PRECONDITIONS: Array<{ id: string; label: string }> = [
    { id: 'inspect', label: t('stoppages.precondition.inspect', 'Inspección visual completa') },
    { id: 'authorize', label: t('stoppages.precondition.authorize', 'Autorización supervisor SST') },
    { id: 'document', label: t('stoppages.precondition.document', 'Registro fotográfico + ZK node') },
  ];

  const { user, userRole } = useFirebase();
  const { selectedProject } = useProject();
  const { nodes: zkNodes } = useRiskEngine();
  const zkSummary = useMemo(
    () => summarizeStoppageZkNodes(zkNodes, selectedProject?.id ?? null),
    [zkNodes, selectedProject?.id],
  );

  const [stoppages, setStoppages] = useState<Stoppage[]>([]);
  const [loading, setLoading] = useState(true);
  const [subError, setSubError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // The stoppage whose resumption the responsible role is signing (modal open
  // state). Resumption is a JURIDICAL act sealed with a biometric signature and
  // persisted server-side — never auto-fired when preconditions complete.
  const [resumeTarget, setResumeTarget] = useState<Stoppage | null>(null);
  const canApproveResume = isApproverRole(userRole);

  // Form state.
  const [category, setCategory] = useState<StoppageCategory>('detencion_voluntaria');
  const [scope, setScope] = useState<StoppageScope>('project');
  const [scopeTargetId, setScopeTargetId] = useState('');
  const [reason, setReason] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);

  // Live subscription.
  useEffect(() => {
    const projectId = selectedProject?.id;
    if (!projectId) {
      setStoppages([]);
      setLoading(false);
      return undefined;
    }
    setLoading(true);
    setSubError(null);
    // Plan §B.5 (2026-05-23): subscribeActiveStoppages aplica where('status',
    // 'in', ['active', 'pending_resumption']) server-side — antes traíamos
    // todo (incluido resumed/cancelled históricos) y filtrábamos client-side.
    // Para proyectos con muchos stoppages históricos esto reduce reads ~80%.
    // El historial reciente se computa abajo a partir de la lista filtrada,
    // que ahora solo cubre los "vivos"; los closed se omiten del historial
    // (era ya muy breve en cualquier caso y consultar histórico completo
    // tendría su propio botón si fuese necesario).
    const unsub = subscribeActiveStoppages(
      projectId,
      (list) => {
        setStoppages(list);
        setSubError(null);
        setLoading(false);
      },
      (err) => {
        // Fail-loud: a silently-empty list reads as "no active stoppages" (all
        // clear) when the feed actually failed — an approver could miss a live
        // stoppage awaiting their signed resumption. Surface a blocking error
        // and suppress the misleading empty-state below.
        logger.error('stoppages_sub_error', { err: String(err) });
        setSubError(
          t(
            'stoppages.sub_error',
            'No se pudieron cargar las paralizaciones. Reintentá; no asumas que no hay ninguna activa.',
          ),
        );
        setLoading(false);
      },
    );
    return () => unsub();
  }, [selectedProject?.id, t]);

  const summary = useMemo(() => summarize(stoppages), [stoppages]);

  // Ya server-side filter — `stoppages` solo contiene active|pending_resumption.
  const activeStoppages = stoppages;

  const resetForm = () => {
    setCategory('detencion_voluntaria');
    setScope('project');
    setScopeTargetId('');
    setReason('');
    setShowForm(false);
    setFeedback(null);
  };

  const handleDeclare = async () => {
    if (!selectedProject || !user) {
      setFeedback(t('stoppages.feedback.need_project', 'Necesitás un proyecto activo y estar autenticado.'));
      return;
    }
    setSubmitting(true);
    setFeedback(null);
    try {
      // Audited server route: declaredByUid + declaredByRole come from the
      // verified token (a worker cannot fabricate an approver-level declare for
      // a non-voluntary category) and the id is server-minted (no client RNG).
      // Then persist the canonical stoppage the route returns.
      const { stoppage } = await declareStoppageApi(selectedProject.id, {
        category,
        scope,
        scopeTargetId: scopeTargetId || selectedProject.id,
        reason,
        resumptionPreconditions: DEFAULT_PRECONDITIONS,
      });
      await saveStoppage(stoppage, selectedProject.id);
      setFeedback(
        t('stoppages.feedback.declared_success', {
          defaultValue: 'Paralización declarada ({{id}}). Aparece en lista activa.',
          id: stoppage.id.slice(0, 12),
        }),
      );
      resetForm();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn('declareStoppage failed', { err: msg });
      setFeedback(
        t('stoppages.feedback.declare_failed', {
          defaultValue: 'No se pudo declarar: {{msg}}',
          msg,
        }),
      );
    } finally {
      setSubmitting(false);
    }
  };

  /**
   * Marca una precondición como cumplida + actualiza Firestore. Cuando todas
   * quedan cumplidas el stoppage transiciona a 'pending_resumption' — pero la
   * reanudación NO es automática: exige que un rol aprobador firme la
   * reanudación en el modal (acto jurídico, ruta server-side auditada). El
   * antiguo auto-resume client-side con rol hardcodeado 'supervisor' se eliminó.
   */
  const handleFulfillPrecondition = useCallback(
    async (stoppage: Stoppage, preconditionId: string) => {
      if (!user || !selectedProject) return;
      try {
        // Route through the AUDITED server route — it stamps verifierUid from
        // the token (a client cannot attribute a verification to someone else)
        // and writes audit_logs — then persist the returned stoppage.
        const { stoppage: updated } = await markStoppagePreconditionFulfilledApi(
          selectedProject.id,
          { stoppage, preconditionId },
        );
        await updateStoppageStatus(selectedProject.id, stoppage.id, {
          resumptionPreconditions: updated.resumptionPreconditions,
          status: updated.status,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn('handleFulfillPrecondition failed', { err: msg });
        // Spanish-CL copy (CLAUDE.md #2) — mirror the declare path; the raw
        // error/engine code is an interpolation, not the whole feedback body.
        setFeedback(
          t('stoppages.feedback.precondition_failed', {
            defaultValue: 'No se pudo marcar la precondición: {{msg}}',
            msg,
          }),
        );
      }
    },
    [user, selectedProject, t],
  );

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 space-y-6">
        <header className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-black text-primary-token tracking-tight">
              {t('stoppages.title', 'Paralizaciones (stop-work)')}
            </h1>
            <p className="text-xs text-zinc-500 mt-1 max-w-xl">
              {t(
                'stoppages.subtitle',
                'Toda paralización queda registrada con autoría, motivo y precondiciones para reanudar. La reanudación NO es automática — exige verificación.',
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowForm((v) => !v)}
            disabled={!selectedProject}
            className="rounded-xl bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white px-3 py-2 text-xs font-black uppercase tracking-widest flex items-center gap-2 transition-colors"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            {t('stoppages.cta_declare', 'Declarar paralización')}
          </button>
        </header>

        {!selectedProject ? (
          <div className="rounded-2xl border border-default-token bg-elevated p-6 text-center text-sm text-zinc-500">
            {t('stoppages.empty.select_project', 'Seleccioná un proyecto para ver paralizaciones.')}
          </div>
        ) : loading ? (
          <div className="flex items-center justify-center py-16 text-zinc-500">
            <Loader2 className="w-6 h-6 animate-spin" />
          </div>
        ) : (
          <>
            <StoppageSummaryCard summary={summary} projectLabel={selectedProject.name} />

            {zkSummary.total > 0 && (
              <div
                data-testid="stoppage-zk-summary"
                className="flex flex-wrap items-center gap-2 rounded-xl border border-default-token bg-surface px-4 py-2.5 text-xs text-secondary-token"
              >
                <span className="font-bold text-primary-token">Trazabilidad ZK paralizaciones:</span>
                <button
                  type="button"
                  data-testid="stoppage-zk-action-orders"
                  onClick={() => navigate('/corrective-actions')}
                  className="min-h-11 rounded-full border border-default-token bg-elevated px-3 py-1 text-secondary-token hover:text-primary-token hover:border-sky-500/40 focus:outline-none focus:ring-2 focus:ring-sky-500/40 transition-colors"
                >
                  {zkSummary.orders} órdenes →
                </button>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  data-testid="stoppage-zk-action-resumptions"
                  onClick={() => navigate('/lessons')}
                  className="min-h-11 rounded-full border border-default-token bg-elevated px-3 py-1 text-secondary-token hover:text-primary-token hover:border-sky-500/40 focus:outline-none focus:ring-2 focus:ring-sky-500/40 transition-colors"
                >
                  {zkSummary.resumptions} levantamientos →
                </button>
              </div>
            )}

            {subError && (
              <div
                role="alert"
                data-testid="stoppages.subError"
                className="rounded-xl border border-rose-300 bg-rose-50 dark:bg-rose-900/20 dark:border-rose-700 p-3 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2"
              >
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                <span>{humanErrorMessage(subError)}</span>
              </div>
            )}

            {feedback && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-900/20 dark:border-amber-700 p-3 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                <span>{feedback}</span>
              </div>
            )}

            {showForm && (
              <section className="rounded-2xl border border-rose-200 bg-rose-50/40 dark:bg-rose-900/10 dark:border-rose-800 p-4 space-y-3">
                <h2 className="text-sm font-black text-rose-700 dark:text-rose-300 uppercase tracking-widest">
                  {t('stoppages.form.heading', 'Nueva paralización')}
                </h2>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="space-y-1 text-xs">
                    <span className="font-bold text-secondary-token">
                      {t('stoppages.form.field_category', 'Categoría')}
                    </span>
                    <select
                      value={category}
                      onChange={(e) => setCategory(e.target.value as StoppageCategory)}
                      data-testid="stoppages.form.category"
                      className="w-full rounded-lg border border-default-token bg-surface px-2 py-1.5 text-primary-token"
                    >
                      {/* Non-approvers may only declare voluntary stop-work (their
                          own authority). Other categories require an approver role
                          and the SERVER rejects them from a non-approver token —
                          gate the options so the form never offers a 400. */}
                      {Object.entries(CATEGORY_LABELS)
                        .filter(([k]) => canApproveResume || k === 'detencion_voluntaria')
                        .map(([k, v]) => (
                          <option key={k} value={k}>{v}</option>
                        ))}
                    </select>
                    {!canApproveResume && (
                      <span className="block text-[10px] text-muted-token">
                        {t(
                          'stoppages.form.voluntary_only',
                          'Como trabajador podés declarar una detención voluntaria (stop-work). Las demás categorías las declara un supervisor, prevencionista o gerente.',
                        )}
                      </span>
                    )}
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="font-bold text-secondary-token">
                      {t('stoppages.form.field_scope', 'Alcance')}
                    </span>
                    <select
                      value={scope}
                      onChange={(e) => setScope(e.target.value as StoppageScope)}
                      className="w-full rounded-lg border border-default-token bg-surface px-2 py-1.5 text-primary-token"
                    >
                      {Object.entries(SCOPE_LABELS).map(([k, v]) => (
                        <option key={k} value={k}>{v}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="block space-y-1 text-xs">
                  <span className="font-bold text-secondary-token">
                    {t(
                      'stoppages.form.field_scope_target',
                      'Identificador del alcance (zona/tarea/equipo) — vacío = proyecto entero',
                    )}
                  </span>
                  <input
                    type="text"
                    value={scopeTargetId}
                    onChange={(e) => setScopeTargetId(e.target.value)}
                    placeholder={t(
                      'stoppages.form.scope_target_placeholder',
                      '(opcional) ej: zona-norte-2, task-12345',
                    )}
                    className="w-full rounded-lg border border-default-token bg-surface px-2 py-1.5 text-primary-token"
                  />
                </label>
                <label className="block space-y-1 text-xs">
                  <span className="font-bold text-secondary-token">
                    {t('stoppages.form.field_reason', 'Motivo (mín 15 caracteres)')}
                  </span>
                  <textarea
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    rows={3}
                    placeholder={t(
                      'stoppages.form.reason_placeholder',
                      'Describí el riesgo identificado, condiciones observadas, normativa aplicable…',
                    )}
                    className="w-full rounded-lg border border-default-token bg-surface px-2 py-1.5 text-primary-token"
                  />
                </label>
                <div className="text-[10px] text-zinc-500">
                  {t(
                    'stoppages.form.preconditions_note',
                    'Precondiciones por defecto: inspección visual + autorización SST + registro fotográfico. Podés editarlas después por stoppage individual.',
                  )}
                </div>
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={resetForm}
                    className="px-3 py-1.5 rounded-lg text-xs font-bold text-secondary-token hover:bg-zinc-100 dark:hover:bg-white/5"
                  >
                    {t('common.cancel', 'Cancelar')}
                  </button>
                  <button
                    type="button"
                    onClick={handleDeclare}
                    disabled={submitting || reason.trim().length < 15}
                    className="px-3 py-1.5 rounded-lg text-xs font-black uppercase tracking-widest bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white flex items-center gap-2"
                  >
                    {submitting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <OctagonAlert className="w-3.5 h-3.5" />}
                    {t('stoppages.form.submit', 'Declarar')}
                  </button>
                </div>
              </section>
            )}

            {/* Lista de paralizaciones activas + pending. */}
            <section className="space-y-3">
              <h2 className="text-xs font-black text-zinc-500 uppercase tracking-widest">
                {t('stoppages.list.active_heading', {
                  defaultValue: 'Paralizaciones activas ({{count}})',
                  count: activeStoppages.length,
                })}
              </h2>
              {activeStoppages.length === 0 ? (
                // Suppress the "all clear" message when the feed failed — that
                // would be a dangerous false negative on a life-safety list.
                subError ? null : (
                  <div className="rounded-xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50/60 dark:bg-emerald-900/20 p-4 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4" />
                    {t('stoppages.list.empty_active', 'No hay paralizaciones activas en este proyecto.')}
                  </div>
                )
              ) : (
                <ul className="space-y-3">
                  {activeStoppages.map((s) => (
                    <li
                      key={s.id}
                      className="rounded-2xl border border-rose-200 dark:border-rose-800 bg-elevated p-4 space-y-2"
                    >
                      <header className="flex items-start justify-between gap-2">
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-bold text-rose-700 dark:text-rose-300">
                            {CATEGORY_LABELS[s.category]} · {SCOPE_LABELS[s.scope]}
                          </p>
                          <p className="text-xs text-secondary-token mt-1">{s.reason}</p>
                          <p className="text-[10px] text-zinc-500 mt-1">
                            {t('stoppages.list.declared_by', {
                              defaultValue: 'Declarada por {{uid}} · {{date}}',
                              uid: s.declaredByUid.slice(0, 12),
                              date: new Date(s.declaredAt).toLocaleString('es-CL'),
                            })}
                          </p>
                        </div>
                        <span
                          className={`text-[9px] font-black uppercase tracking-widest px-2 py-0.5 rounded-full ${
                            s.status === 'active'
                              ? 'bg-rose-600 text-white'
                              : 'bg-amber-600 text-white'
                          }`}
                        >
                          {s.status === 'active'
                            ? t('stoppages.status.active', 'Activa')
                            : t('stoppages.status.pending_resumption', 'Pendiente reanudar')}
                        </span>
                      </header>
                      <div className="space-y-1">
                        <p className="text-[10px] font-bold text-zinc-500 uppercase tracking-widest">
                          {t('stoppages.preconditions.heading', 'Precondiciones para reanudar')}
                        </p>
                        <ul className="space-y-1">
                          {s.resumptionPreconditions.map((p) => (
                            <li key={p.id} className="flex items-center justify-between gap-2 text-xs">
                              <span className={p.fulfilled ? 'text-emerald-700 dark:text-emerald-300 line-through' : 'text-secondary-token'}>
                                {p.fulfilled ? '✓' : '○'} {p.label}
                              </span>
                              {!p.fulfilled && (
                                <button
                                  type="button"
                                  onClick={() => handleFulfillPrecondition(s, p.id)}
                                  className="px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-widest bg-emerald-600 hover:bg-emerald-500 text-white"
                                >
                                  {t('stoppages.preconditions.mark_fulfilled', 'Marcar cumplida')}
                                </button>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>

                      {s.status === 'pending_resumption' &&
                        (canApproveResume ? (
                          <button
                            type="button"
                            onClick={() => setResumeTarget(s)}
                            data-testid="stoppages.resumeSign"
                            className="w-full inline-flex items-center justify-center gap-2 rounded-xl border border-teal-700 bg-teal-600 px-3 py-2 text-xs font-black uppercase tracking-widest text-white hover:bg-teal-700 transition-colors"
                          >
                            <ShieldCheck className="w-4 h-4" aria-hidden="true" />
                            {t('stoppages.resume.cta', 'Firmar reanudación')}
                          </button>
                        ) : (
                          <p className="text-[10px] italic text-muted-token">
                            {t(
                              'stoppages.resume.approver_only',
                              'La reanudación debe firmarla un supervisor, prevencionista o gerente.',
                            )}
                          </p>
                        ))}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {resumeTarget && selectedProject && (
              <StoppageResumeModal
                open
                projectId={selectedProject.id}
                stoppage={resumeTarget}
                resumedByRole={userRole}
                onClose={() => setResumeTarget(null)}
                onResumed={(next) => {
                  setResumeTarget(null);
                  // The live subscription drops the resumed stoppage from the
                  // active list (status leaves active|pending_resumption).
                  setFeedback(
                    t('stoppages.resume.success', {
                      defaultValue: 'Reanudación firmada y registrada ({{id}}).',
                      id: next.id.slice(0, 12),
                    }),
                  );
                }}
                onError={(msg) => setFeedback(msg)}
              />
            )}

            {/* Plan §B.5 + §B.6 (2026-05-23): el historial reciente in-page
                se removió porque ahora la subscription server-side trae solo
                stoppages "vivos" (active|pending_resumption). El historial
                completo (resumed/cancelled) sigue accesible via /audit-trail
                con su propia paginación + filtros — más honesto que mostrar
                un slice arbitrario de 5 items. Strings i18n vía t() (Fase B.6).
            */}
            <section className="space-y-2 text-xs text-muted-token flex items-center gap-2">
              <PauseCircle className="w-3.5 h-3.5" aria-hidden="true" />
              <span>
                {t(
                  'stoppages.history.audit_trail_hint_prefix',
                  'Para historial completo de paralizaciones finalizadas o canceladas, consultá ',
                )}
                <a href="/audit-trail" className="text-rose-600 hover:underline font-medium">
                  {t('stoppages.history.audit_trail_link', 'Audit Trail')}
                </a>
                .
              </span>
            </section>
          </>
        )}
      </div>
    </div>
  );
}

export default StoppageMonitor;
