// Praeventio Guard — Management of Change (MOC) page.
//
// Decisión fundador F5(changeMgmt): página dedicada que monta el trío
// adapter-backed (persistencia real en Firestore vía `/api/sprint-k`):
//
//   - <ChangeDeclarationForm />  → declareMoc()  (admin declara el cambio)
//   - <MOCStatusPanel />         → useMocList() + closeMoc() (overview admin:
//                                  cobertura de acknowledgment + cierre con
//                                  guardrail 100%)
//   - <AcknowledgmentBanner />   → usePendingMocAcks() + acknowledgeMoc()
//                                  (el trabajador afectado confirma lectura
//                                  con firma biométrica)
//
// El flujo completo: declarar cambio → estado MOC con % de cobertura →
// banner de acknowledgment para los trabajadores afectados.
//
// Distinto del page legacy `OperationalChanges.tsx` (ruta
// `/operational-changes`), que usa el client store + el router pure-compute
// `changeMgmt.ts`. Esta página usa la superficie ADAPTER-BACKED
// (`operationalChange.ts` montada en `/api/sprint-k/:projectId/moc/*`), que
// persiste declaraciones/acks y los devuelve con summaries calculados
// server-side — el dato real del proyecto.
//
// Vida-safety: leer/confirmar tu propio cambio operacional NO es tier-gated
// (CLAUDE.md #11). El dato viene del proyecto seleccionado vía ProjectContext.

import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GitCompare, Inbox, ListChecks, PlusCircle } from 'lucide-react';

import { useProject } from '../contexts/ProjectContext';
import { useRiskEngine } from '../hooks/useRiskEngine';
import type { RiskNode } from '../types';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from '../services/zettelkasten/canonicalKindAlias';
import { ChangeDeclarationForm } from '../components/changeMgmt/ChangeDeclarationForm';
import { MOCStatusPanel } from '../components/changeMgmt/MOCStatusPanel';
import { AcknowledgmentBanner } from '../components/changeMgmt/AcknowledgmentBanner';
import { usePendingMocAcks } from '../hooks/useOperationalChange';
import type { OperationalChange } from '../services/changeMgmt/operationalChangeService';
import { logger } from '../utils/logger';

type Tab = 'declare' | 'overview';

export interface ChangeManagementZkSummary {
  total: number;
  mocLifecycle: number;
  governanceDocs: number;
  inspectionsCompliance: number;
}

const MOC_LIFECYCLE_KINDS = new Set([
  'operational-change-declared',
  'apertura-faena',
  'cierre-faena',
  'aviso-faena-dt',
  'aviso-faena-seremi',
]);

const MOC_GOVERNANCE_KINDS = new Set([
  'matriz-aspectos-ambientales',
  'matriz-legal-aplicable',
  'reglamento-interno',
  'mof-manual-organizacion-funciones',
  'organigrama-prevencion',
  'certificacion-iso-45001',
  'certificacion-ohsas-18001',
]);

const MOC_COMPLIANCE_KINDS = new Set([
  'derecho-saber',
  'derecho-saber-recibido',
  'odi-obligacion-informar',
  'fiscalizacion-dt',
  'fiscalizacion-seremi',
  'fiscalizacion-sernageomin',
  'observacion-seremi',
  'multa-recibida',
]);

export function summarizeChangeManagementZkNodes(
  nodes: ReadonlyArray<RiskNode>,
  projectId?: string,
): ChangeManagementZkSummary {
  let mocLifecycle = 0;
  let governanceDocs = 0;
  let inspectionsCompliance = 0;

  for (const node of nodes) {
    if (projectId && node.projectId !== projectId) continue;
    const rawKind =
      resolveEffectiveCanonicalKind(
        typeof node.metadata?.canonicalKind === 'string' ? node.metadata.canonicalKind : undefined,
        typeof node.metadata?.flowStage === 'string' ? node.metadata.flowStage : undefined,
      ) ?? (typeof node.metadata?.sourceType === 'string' ? node.metadata.sourceType : undefined);
    if (!rawKind) continue;
    const kind = resolveCanonicalKind(rawKind);
    if (MOC_LIFECYCLE_KINDS.has(kind)) {
      mocLifecycle += 1;
    } else if (MOC_GOVERNANCE_KINDS.has(kind)) {
      governanceDocs += 1;
    } else if (MOC_COMPLIANCE_KINDS.has(kind)) {
      inspectionsCompliance += 1;
    }
  }

  return {
    total: mocLifecycle + governanceDocs + inspectionsCompliance,
    mocLifecycle,
    governanceDocs,
    inspectionsCompliance,
  };
}

export function ChangeManagement() {
  const { t } = useTranslation();
  const { selectedProject } = useProject();
  const projectId = selectedProject?.id ?? null;
  const { nodes: zkNodes = [] } = useRiskEngine();
  const mocZkSummary = useMemo(
    () => summarizeChangeManagementZkNodes(zkNodes, projectId ?? undefined),
    [zkNodes, projectId],
  );

  const [tab, setTab] = useState<Tab>('overview');
  const [feedback, setFeedback] = useState<string | null>(null);
  // Bumps to force <MOCStatusPanel /> + pending-acks to refetch after a
  // declaration / acknowledgment.
  const [reloadKey, setReloadKey] = useState(0);

  // Pending MOCs where the signed-in worker is affected and has NOT yet
  // acknowledged — real data from GET /api/sprint-k/:projectId/moc/pending-acks.
  const pendingAcks = usePendingMocAcks(projectId);

  const handleDeclared = useCallback(
    (mocId: string) => {
      setFeedback(
        t('change_management.feedback.declared', {
          defaultValue: 'Cambio declarado ({{id}}). Esperando confirmación de los trabajadores afectados.',
          id: mocId.slice(0, 12),
        }),
      );
      setReloadKey((k) => k + 1);
      pendingAcks.refetch();
      setTab('overview');
    },
    [t, pendingAcks],
  );

  const handleAcknowledged = useCallback(
    (change: OperationalChange) => {
      logger.info('moc_acknowledged', { mocId: change.id });
      setReloadKey((k) => k + 1);
      pendingAcks.refetch();
    },
    [pendingAcks],
  );

  const handleClosed = useCallback(
    (mocId: string) => {
      setFeedback(
        t('change_management.feedback.closed', {
          defaultValue: 'MOC cerrado ({{id}}) — marcado como implementado.',
          id: mocId.slice(0, 12),
        }),
      );
      setReloadKey((k) => k + 1);
    },
    [t],
  );

  const handleError = useCallback((message: string) => {
    setFeedback(message);
  }, []);

  const pending = pendingAcks.data?.pending ?? [];

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950">
      <div className="max-w-4xl mx-auto px-4 sm:px-6 py-6 space-y-6">
        <header className="space-y-1" data-testid="change-management.header">
          <h1 className="text-2xl font-black text-slate-900 dark:text-white tracking-tight flex items-center gap-2">
            <GitCompare className="w-6 h-6 text-teal-600 dark:text-teal-400" aria-hidden="true" />
            {t('change_management.title', 'Control de cambios (MOC)')}
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-2xl">
            {t(
              'change_management.subtitle',
              'Declará cambios operacionales, seguí la cobertura de confirmación de lectura y confirmá los que te afectan. Muchos accidentes ocurren por cambios mal comunicados — ISO 45001 §8.1.3.',
            )}
          </p>
        </header>

        {mocZkSummary.total > 0 && (
          <div
            data-testid="change-management-zk-summary"
            className="flex flex-wrap items-center gap-2 rounded-2xl border border-default-token bg-surface px-4 py-2.5 text-xs text-primary-token"
          >
            <span className="font-semibold">
              Contexto ZK Gestión de Cambios ({mocZkSummary.total})
            </span>
            {mocZkSummary.mocLifecycle > 0 && (
              <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
                Cambios/Faena: {mocZkSummary.mocLifecycle}
              </span>
            )}
            {mocZkSummary.governanceDocs > 0 && (
              <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
                Gobernanza SGI: {mocZkSummary.governanceDocs}
              </span>
            )}
            {mocZkSummary.inspectionsCompliance > 0 && (
              <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
                ODI/Fiscalizaciones: {mocZkSummary.inspectionsCompliance}
              </span>
            )}
          </div>
        )}

        {!projectId ? (
          <div
            className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-6 text-center text-sm text-slate-500 dark:text-slate-400"
            data-testid="change-management.empty.noProject"
          >
            {t('change_management.empty.select_project', 'Seleccioná un proyecto para gestionar sus cambios operacionales.')}
          </div>
        ) : (
          <>
            {/* Worker-facing: banners de cada MOC pendiente de TU confirmación.
                Dato real de pending-acks (server filtra por affectedWorkerUids
                === caller y sin ack previo). */}
            {pending.length > 0 && (
              <section
                className="space-y-3"
                aria-label={t('change_management.pending.label', 'Cambios pendientes de tu confirmación')}
                data-testid="change-management.pendingAcks"
              >
                <h2 className="text-sm font-bold text-slate-700 dark:text-slate-200 flex items-center gap-2">
                  <Inbox className="w-4 h-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                  {t('change_management.pending.heading', {
                    defaultValue: 'Pendientes de tu confirmación ({{n}})',
                    n: pending.length,
                  })}
                </h2>
                {pending.map((change) => (
                  <AcknowledgmentBanner
                    key={change.id}
                    projectId={projectId}
                    change={change}
                    onAcknowledged={handleAcknowledged}
                    onError={handleError}
                  />
                ))}
              </section>
            )}

            {feedback && (
              <p
                className="rounded-xl border border-teal-300 dark:border-teal-700 bg-teal-50 dark:bg-teal-900/30 text-teal-800 dark:text-teal-200 text-xs px-3 py-2"
                role="status"
                data-testid="change-management.feedback"
              >
                {feedback}
              </p>
            )}

            <nav
              className="flex gap-2 border-b border-slate-200 dark:border-slate-800"
              aria-label={t('change_management.tabs.label', 'Vistas de control de cambios')}
            >
              <button
                type="button"
                onClick={() => setTab('overview')}
                className={`px-3 py-2 text-xs font-bold inline-flex items-center gap-1.5 border-b-2 -mb-px ${
                  tab === 'overview'
                    ? 'border-teal-600 text-teal-700 dark:text-teal-300'
                    : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
                }`}
                data-testid="change-management.tab.overview"
                aria-current={tab === 'overview' ? 'page' : undefined}
              >
                <ListChecks className="w-4 h-4" aria-hidden="true" />
                {t('change_management.tabs.overview', 'Cobertura')}
              </button>
              <button
                type="button"
                onClick={() => setTab('declare')}
                className={`px-3 py-2 text-xs font-bold inline-flex items-center gap-1.5 border-b-2 -mb-px ${
                  tab === 'declare'
                    ? 'border-teal-600 text-teal-700 dark:text-teal-300'
                    : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
                }`}
                data-testid="change-management.tab.declare"
                aria-current={tab === 'declare' ? 'page' : undefined}
              >
                <PlusCircle className="w-4 h-4" aria-hidden="true" />
                {t('change_management.tabs.declare', 'Declarar cambio')}
              </button>
            </nav>

            {tab === 'declare' ? (
              <ChangeDeclarationForm
                projectId={projectId}
                onDeclared={handleDeclared}
                onError={(message) => handleError(message)}
              />
            ) : (
              <MOCStatusPanel
                key={reloadKey}
                projectId={projectId}
                onClosed={handleClosed}
                onError={handleError}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}

export default ChangeManagement;
