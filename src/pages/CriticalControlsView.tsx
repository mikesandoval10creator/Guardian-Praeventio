// Praeventio Guard — Sprint K vidas críticas wire UI (2026-05-22).
//
// Page `/critical-controls`. Service `criticalControlsLibrary.ts`
// (CRITICAL_CONTROLS_LIBRARY catálogo + validatePreTask) + card
// `BarrierAnalysisCard` existían sin page consumidor. Aquí se wire.
//
// UX: el supervisor elige una `riskCategory` (altura / electric /
// confinado / caliente / quimico), revisa los controles del catálogo,
// marca cuáles están presentes en terreno (válida en vivo Firestore),
// y ve el resultado de `validatePreTask` + análisis de barreras (HCA).

import { useEffect, useMemo, useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import {
  Shield,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Filter,
  Library,
} from 'lucide-react';

import { useFirebase } from '../contexts/FirebaseContext';
import { useProject } from '../contexts/ProjectContext';
import { useRiskEngine } from '../hooks/useRiskEngine';
import { PreShiftCausalSynthesisPanel } from '../components/zettelkasten/PreShiftCausalSynthesisPanel';
import type { RiskNode } from '../types';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from '../services/zettelkasten/canonicalKindAlias';
import { BarrierAnalysisCard } from '../components/criticalControls/BarrierAnalysisCard';
import {
  CRITICAL_CONTROLS_LIBRARY,
  getControlsForRisk,
  validatePreTask,
  type CriticalControl,
  type ControlValidation,
} from '../services/criticalControls/criticalControlsLibrary';
import {
  saveControlValidation,
  subscribeControlValidations,
} from '../services/criticalControls/controlValidationsStore';
import { useFailureLibrarySummary } from '../hooks/useControlComparator';
import { logger } from '../utils/logger';

// Reference panel for the documented failure-mode library. Renders a real
// `Record<string, number>` breakdown (engine controlFailureLibrary) as a
// sorted count list — honest "—" when a breakdown is empty, never fabricated.
function FailureBreakdown({
  title,
  counts,
}: {
  title: string;
  counts: Record<string, number>;
}) {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  return (
    <div className="rounded-lg bg-zinc-50 dark:bg-white/5 p-2">
      <p className="text-[10px] font-black text-muted-token uppercase tracking-widest mb-1">
        {title}
      </p>
      {entries.length === 0 ? (
        <p className="text-[10px] text-muted-token">—</p>
      ) : (
        <ul className="space-y-0.5">
          {entries.map(([key, n]) => (
            <li
              key={key}
              className="flex items-center justify-between text-[11px] text-secondary-token"
            >
              <span className="truncate">{key}</span>
              <span className="font-mono font-bold ml-2">{n}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export interface CriticalControlsZkSummary {
  total: number;
  engineeringControls: number;
  eppBarriers: number;
  complianceKpis: number;
}

const CONTROLS_ENGINEERING_KINDS = new Set([
  'engineering-control',
  'bowtie-analysis',
  'permit-buceo',
  'permit-radiografia',
  'horometro-reading',
  'maintenance-threshold-reached',
  'maintenance-task-completed',
]);

const CONTROLS_EPP_BARRIER_KINDS = new Set([
  'epp-helmet',
  'epp-harness',
  'epp-respirator-half',
  'epp-respirator-full',
  'epp-respirator-papr',
  'epp-eye-protection',
  'epp-hearing-double',
  'epp-hearing-single',
  'epp-gloves-cut-A',
  'epp-gloves-chemical',
  'epp-boots-dielectric',
  'epp-boots-steel',
  'epp-flame-retardant',
  'epp-arc-flash',
  'epp-hi-vis',
  'epp-fall-arrest',
  'epp-exposure-pairing',
  'epp-fit-test',
  'epp-stockout-warning',
]);

const CONTROLS_AUDIT_KINDS = new Set([
  'kpi-cumplimiento-ipercs',
  'kpi-cumplimiento-inspecciones',
  'kpi-cumplimiento-charlas',
  'auditoria-externa',
]);

export function summarizeCriticalControlsZkNodes(
  nodes: ReadonlyArray<RiskNode>,
  projectId?: string,
): CriticalControlsZkSummary {
  let engineeringControls = 0;
  let eppBarriers = 0;
  let complianceKpis = 0;

  for (const node of nodes) {
    if (projectId && node.projectId !== projectId) continue;
    const rawKind =
      resolveEffectiveCanonicalKind(
        typeof node.metadata?.canonicalKind === 'string' ? node.metadata.canonicalKind : undefined,
        typeof node.metadata?.flowStage === 'string' ? node.metadata.flowStage : undefined,
      ) ?? (typeof node.metadata?.sourceType === 'string' ? node.metadata.sourceType : undefined);
    if (!rawKind) continue;
    const kind = resolveCanonicalKind(rawKind);
    if (CONTROLS_ENGINEERING_KINDS.has(kind)) {
      engineeringControls += 1;
    } else if (CONTROLS_EPP_BARRIER_KINDS.has(kind)) {
      eppBarriers += 1;
    } else if (CONTROLS_AUDIT_KINDS.has(kind)) {
      complianceKpis += 1;
    }
  }

  return {
    total: engineeringControls + eppBarriers + complianceKpis,
    engineeringControls,
    eppBarriers,
    complianceKpis,
  };
}

// Plan 2026-05-24 §Fase B.6 batch2 — i18n sweep CriticalControlsView.
export function CriticalControlsView() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { user } = useFirebase();
  const { selectedProject } = useProject();
  const { nodes: zkNodes = [] } = useRiskEngine();
  const controlsZkSummary = useMemo(
    () => summarizeCriticalControlsZkNodes(zkNodes, selectedProject?.id),
    [zkNodes, selectedProject?.id],
  );

  const RISK_CATEGORIES: Array<{ id: string; label: string }> = [
    { id: 'altura', label: t('critical_controls.risk.altura', 'Trabajo en altura') },
    { id: 'electric', label: t('critical_controls.risk.electric', 'Riesgo eléctrico') },
    { id: 'confinado', label: t('critical_controls.risk.confinado', 'Espacio confinado') },
    { id: 'caliente', label: t('critical_controls.risk.caliente', 'Trabajo en caliente') },
    { id: 'quimico', label: t('critical_controls.risk.quimico', 'Productos químicos / Hazmat') },
  ];

  const LEVEL_LABELS: Record<string, string> = {
    elimination: t('critical_controls.level.elimination', 'Eliminación'),
    substitution: t('critical_controls.level.substitution', 'Sustitución'),
    engineering: t('critical_controls.level.engineering', 'Ingeniería'),
    administrative: t('critical_controls.level.administrative', 'Administrativo'),
    epp: t('critical_controls.level.epp', 'EPP'),
  };

  const [riskCategory, setRiskCategory] = useState<string>('altura');
  const [validations, setValidations] = useState<ControlValidation[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingControlId, setSavingControlId] = useState<string | null>(null);

  // Failure-mode library (reference): real summary from the controlFailureLibrary
  // engine via GET /controls/failures/summary. Surfaces documented failure modes
  // so supervisors see what can go wrong with controls — honest empty/error states.
  const failureSummary = useFailureLibrarySummary(selectedProject?.id ?? null);

  useEffect(() => {
    const projectId = selectedProject?.id;
    if (!projectId) {
      setValidations([]);
      setLoading(false);
      return undefined;
    }
    setLoading(true);
    const unsub = subscribeControlValidations(
      projectId,
      (list) => {
        setValidations(list);
        setLoading(false);
      },
      (err) => {
        logger.warn('control_validations_sub_error', { err: String(err) });
        setLoading(false);
      },
    );
    return () => unsub();
  }, [selectedProject?.id]);

  const controlsForCategory: CriticalControl[] = useMemo(
    () => getControlsForRisk(riskCategory),
    [riskCategory],
  );

  // Solo las validaciones aplicables a esta categoría (filtramos por
  // controlId que existe en CRITICAL_CONTROLS_LIBRARY[riskCategory]).
  const validationsForCategory = useMemo(() => {
    const ids = new Set(controlsForCategory.map((c) => c.id));
    return validations.filter((v) => ids.has(v.controlId));
  }, [validations, controlsForCategory]);

  const preTaskResult = useMemo(
    () =>
      user
        ? validatePreTask(riskCategory, validationsForCategory, user.uid)
        : null,
    [riskCategory, validationsForCategory, user],
  );

  const togglePresence = useCallback(
    async (control: CriticalControl) => {
      if (!user || !selectedProject) return;
      const existing = validationsForCategory.find((v) => v.controlId === control.id);
      const newPresent = !existing?.present;
      const validation: ControlValidation = {
        controlId: control.id,
        present: newPresent,
        validatedByUid: user.uid,
        validatedAt: new Date().toISOString(),
      };
      setSavingControlId(control.id);
      try {
        await saveControlValidation(selectedProject.id, 'project', validation);
      } catch (err) {
        logger.warn('saveControlValidation failed', { err: String(err) });
      } finally {
        setSavingControlId(null);
      }
    },
    [user, selectedProject, validationsForCategory],
  );

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 space-y-6">
        <header>
          <h1 className="text-2xl font-black text-primary-token tracking-tight flex items-center gap-2">
            <Shield className="w-6 h-6 text-emerald-500" /> {t('critical_controls.title', 'Controles críticos por riesgo')}
          </h1>
          <p className="text-xs text-muted-token mt-1 max-w-2xl">
            {t(
              'critical_controls.subtitle',
              'Catálogo HCA (Hierarchy of Controls) ISO 45001 § 8.1.2. Marca los controles presentes en terreno; el sistema valida cobertura + balance jerárquico antes de autorizar inicio de tarea.',
            )}
          </p>
        </header>

        {controlsZkSummary.total > 0 && (
          <div
            data-testid="critical-controls-zk-summary"
            className="flex flex-wrap items-center gap-2 rounded-2xl border border-default-token bg-surface px-4 py-2.5 text-xs text-primary-token"
          >
            <span className="font-semibold">
              Contexto ZK Controles Críticos ({controlsZkSummary.total})
            </span>
            {controlsZkSummary.engineeringControls > 0 && (
              <button
                type="button"
                data-testid="critical-controls-zk-action-engineering"
                onClick={() => navigate('/matriz-iper')}
                className="min-h-11 rounded-full border border-default-token bg-elevated px-3 py-1 text-muted-token hover:text-primary-token hover:border-sky-500/40 focus:outline-none focus:ring-2 focus:ring-sky-500/40 transition-colors"
              >
                Ingeniería/Mantención: {controlsZkSummary.engineeringControls} →
              </button>
            )}
            {controlsZkSummary.eppBarriers > 0 && (
              <button
                type="button"
                data-testid="critical-controls-zk-action-epp"
                onClick={() => navigate('/epp')}
                className="min-h-11 rounded-full border border-default-token bg-elevated px-3 py-1 text-muted-token hover:text-primary-token hover:border-sky-500/40 focus:outline-none focus:ring-2 focus:ring-sky-500/40 transition-colors"
              >
                Barreras EPP: {controlsZkSummary.eppBarriers} →
              </button>
            )}
            {controlsZkSummary.complianceKpis > 0 && (
              <button
                type="button"
                data-testid="critical-controls-zk-action-kpis"
                onClick={() => navigate('/audits')}
                className="min-h-11 rounded-full border border-default-token bg-elevated px-3 py-1 text-muted-token hover:text-primary-token hover:border-sky-500/40 focus:outline-none focus:ring-2 focus:ring-sky-500/40 transition-colors"
              >
                KPIs/Auditoría: {controlsZkSummary.complianceKpis} →
              </button>
            )}
          </div>
        )}

        <PreShiftCausalSynthesisPanel
          nodes={zkNodes}
          projectId={selectedProject?.id}
          testId="critical-controls-causal-synthesis"
        />

        {/* Selector de categoría de riesgo. */}
        <section className="rounded-2xl border border-default-token bg-white dark:bg-zinc-900/60 p-4">
          <div className="flex items-center gap-2 mb-3 text-xs font-black text-muted-token uppercase tracking-widest">
            <Filter className="w-3.5 h-3.5" />
            {t('critical_controls.filter_label', 'Tipo de riesgo')}
          </div>
          <div className="flex flex-wrap gap-2">
            {RISK_CATEGORIES.map((cat) => (
              <button
                key={cat.id}
                type="button"
                onClick={() => setRiskCategory(cat.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                  riskCategory === cat.id
                    ? 'bg-emerald-600 text-white'
                    : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700'
                }`}
              >
                {cat.label}
              </button>
            ))}
          </div>
        </section>

        {!selectedProject ? (
          <div className="rounded-2xl border border-default-token bg-white dark:bg-zinc-900/60 p-6 text-center text-sm text-muted-token">
            {t('critical_controls.empty.select_project', 'Seleccioná un proyecto para registrar validaciones.')}
          </div>
        ) : loading ? (
          <div className="flex items-center justify-center py-16 text-muted-token">
            <Loader2 className="w-6 h-6 animate-spin" />
          </div>
        ) : (
          <>
            {/* Análisis de barreras (HCA) por categoría. */}
            <BarrierAnalysisCard
              riskCategory={riskCategory}
              catalog={CRITICAL_CONTROLS_LIBRARY}
              validations={validationsForCategory}
            />

            {/* Resultado pre-task. */}
            {preTaskResult && (
              <section
                className={`rounded-2xl border p-4 space-y-2 ${
                  preTaskResult.authorizedToStart
                    ? 'border-emerald-300 bg-emerald-50 dark:bg-emerald-900/20 dark:border-emerald-700'
                    : 'border-rose-300 bg-rose-50 dark:bg-rose-900/20 dark:border-rose-700'
                }`}
              >
                <header className="flex items-center justify-between">
                  <h2 className="text-sm font-black uppercase tracking-widest flex items-center gap-2">
                    {preTaskResult.authorizedToStart ? (
                      <>
                        <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                        <span className="text-emerald-700 dark:text-emerald-300">
                          {t('critical_controls.result.authorized', 'Autorizado para iniciar')}
                        </span>
                      </>
                    ) : (
                      <>
                        <AlertTriangle className="w-4 h-4 text-rose-600" />
                        <span className="text-rose-700 dark:text-rose-300">
                          {t('critical_controls.result.not_authorized', 'NO autorizado')}
                        </span>
                      </>
                    )}
                  </h2>
                  <span className="text-xs font-mono">
                    {preTaskResult.controlsPresent}/{preTaskResult.controlsRequired} · {preTaskResult.coveragePercent}%
                  </span>
                </header>
                {!preTaskResult.isHierarchyBalanced && (
                  <p className="text-xs text-rose-700 dark:text-rose-300">
                    {t(
                      'critical_controls.result.hierarchy_unbalanced',
                      'Jerarquía desequilibrada: solo se reportan controles de bajo nivel (EPP). Sumá controles de ingeniería o eliminación antes de iniciar.',
                    )}
                  </p>
                )}
                {preTaskResult.missing.length > 0 && (
                  <div className="text-xs text-secondary-token">
                    <strong>{t('critical_controls.result.missing_label', 'Faltantes:')}</strong>
                    <ul className="mt-1 space-y-0.5 ml-4 list-disc">
                      {preTaskResult.missing.map((m) => (
                        <li key={m.id}>
                          {m.label} <span className="text-muted-token">({LEVEL_LABELS[m.level] ?? m.level})</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>
            )}

            {/* Tabla de controles del catálogo con toggle de presencia. */}
            <section className="rounded-2xl border border-default-token bg-white dark:bg-zinc-900/60 p-4 space-y-2">
              <h2 className="text-xs font-black text-muted-token uppercase tracking-widest mb-2">
                {t('critical_controls.catalog.heading', {
                  defaultValue: 'Catálogo HCA — {{category}}',
                  category: RISK_CATEGORIES.find((c) => c.id === riskCategory)?.label ?? '',
                })}
              </h2>
              <ul className="space-y-1">
                {controlsForCategory.map((control) => {
                  const validation = validationsForCategory.find((v) => v.controlId === control.id);
                  const isPresent = validation?.present === true;
                  return (
                    <li
                      key={control.id}
                      className="flex items-center justify-between gap-2 p-2 rounded-lg hover:bg-zinc-50 dark:hover:bg-white/5"
                    >
                      <div className="flex-1 min-w-0">
                        <p className={`text-xs font-bold ${isPresent ? 'text-emerald-700 dark:text-emerald-300' : 'text-zinc-700 dark:text-zinc-300'}`}>
                          {isPresent ? '✓ ' : '○ '}{control.label}
                        </p>
                        <p className="text-[10px] text-muted-token mt-0.5">
                          {LEVEL_LABELS[control.level] ?? control.level} · {control.verificationMethod}
                          {control.normReference ? ` · ${control.normReference}` : ''}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => togglePresence(control)}
                        disabled={savingControlId === control.id}
                        className={`px-3 py-1 rounded-lg text-[10px] font-black uppercase tracking-widest ${
                          isPresent
                            ? 'bg-emerald-600 text-white hover:bg-emerald-500'
                            : 'bg-zinc-200 dark:bg-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-300 dark:hover:bg-zinc-600'
                        } disabled:opacity-50 transition-colors min-w-[88px]`}
                      >
                        {savingControlId === control.id ? (
                          <Loader2 className="w-3 h-3 animate-spin mx-auto" />
                        ) : isPresent ? (
                          t('critical_controls.catalog.present', 'Presente')
                        ) : (
                          t('critical_controls.catalog.mark', 'Marcar')
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>

            {/* Biblioteca de modos de falla — referencia real (engine
                controlFailureLibrary vía GET /controls/failures/summary). */}
            <section
              className="rounded-2xl border border-default-token bg-white dark:bg-zinc-900/60 p-4 space-y-3"
              data-testid="critical-controls.failure-library"
            >
              <h2 className="text-xs font-black text-muted-token uppercase tracking-widest flex items-center gap-2">
                <Library className="w-3.5 h-3.5" />
                {t('critical_controls.failure_library.heading', 'Biblioteca de modos de falla (referencia)')}
              </h2>
              {failureSummary.loading ? (
                <div
                  className="flex items-center gap-2 text-xs text-muted-token"
                  data-testid="critical-controls.failure-library.loading"
                >
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  {t('critical_controls.failure_library.loading', 'Cargando biblioteca…')}
                </div>
              ) : failureSummary.error ? (
                <p
                  className="text-xs text-amber-700 dark:text-amber-300"
                  role="alert"
                  data-testid="critical-controls.failure-library.error"
                >
                  {t('critical_controls.failure_library.error', 'No se pudo cargar la biblioteca de modos de falla.')}
                </p>
              ) : !failureSummary.data || failureSummary.data.summary.totalEntries === 0 ? (
                <p
                  className="text-xs text-muted-token"
                  data-testid="critical-controls.failure-library.empty"
                >
                  {t('critical_controls.failure_library.empty', 'Aún no hay modos de falla documentados.')}
                </p>
              ) : (
                <div className="space-y-3" data-testid="critical-controls.failure-library.content">
                  <p className="text-xs text-secondary-token">
                    {t('critical_controls.failure_library.total', {
                      defaultValue: '{{n}} modos de falla documentados',
                      n: failureSummary.data.summary.totalEntries,
                    })}
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <FailureBreakdown
                      title={t('critical_controls.failure_library.by_mode', 'Por modo de falla')}
                      counts={failureSummary.data.summary.byFailureMode}
                    />
                    <FailureBreakdown
                      title={t('critical_controls.failure_library.by_control', 'Por tipo de control')}
                      counts={failureSummary.data.summary.byControlKind}
                    />
                    <FailureBreakdown
                      title={t('critical_controls.failure_library.by_frequency', 'Por frecuencia')}
                      counts={failureSummary.data.summary.byFrequencyTier}
                    />
                  </div>
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}

export default CriticalControlsView;
