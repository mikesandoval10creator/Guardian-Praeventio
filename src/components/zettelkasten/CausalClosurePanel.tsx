import React, { useMemo } from 'react';
import type { RiskNode } from '../../types';
import {
  computeCausalClosure,
  computeProjectCausalClosures,
} from '../../services/zettelkasten/causalClosure';

export interface CausalClosurePanelProps {
  nodes: ReadonlyArray<RiskNode>;
  projectId?: string;
  projectNamesById?: Record<string, string>;
  onNavigate?: (path: string) => void;
  testId?: string;
}

function indexBandClass(index: number, hasData: boolean): string {
  if (!hasData) return 'text-zinc-500';
  if (index >= 80) return 'text-emerald-600 dark:text-emerald-400';
  if (index >= 50) return 'text-amber-600 dark:text-amber-400';
  return 'text-rose-600 dark:text-rose-400';
}

export const CausalClosurePanel: React.FC<CausalClosurePanelProps> = ({
  nodes,
  projectId,
  projectNamesById,
  onNavigate,
  testId = 'causal-closure-panel',
}) => {
  const report = useMemo(
    () => computeCausalClosure(nodes, { projectId, maxOpenChains: 6 }),
    [nodes, projectId],
  );

  const projectBreakdown = useMemo(
    () => (projectId ? [] : computeProjectCausalClosures(nodes).slice(0, 5)),
    [nodes, projectId],
  );

  return (
    <section
      className="rounded-2xl border border-default-token bg-surface p-4 sm:p-6"
      data-testid={testId}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div>
          <p className="text-[10px] font-black uppercase tracking-widest text-secondary-token">
            Cierre Causal PDCA
          </p>
          <p className="text-xs text-secondary-token">
            Incidente → RCA → CAPA verificada → Lección → Microcapacitación
          </p>
        </div>
        <div className="text-right">
          <span
            className={`text-3xl font-black ${indexBandClass(report.closureIndex, report.hasData)}`}
            data-testid={`${testId}-index`}
          >
            {report.hasData ? `${report.closureIndex}` : '—'}
          </span>
          <span className="text-[10px] font-bold uppercase tracking-widest text-secondary-token ml-1">
            /100
          </span>
        </div>
      </div>

      {!report.hasData ? (
        <p className="text-xs text-secondary-token" data-testid={`${testId}-empty`}>
          Sin incidentes registrados para calcular cadenas causales PDCA.
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-4">
            {[
              { key: 'rca', label: 'RCA', count: report.stageCoverage.rca },
              { key: 'capa', label: 'CAPA verif.', count: report.stageCoverage.capa },
              { key: 'lesson', label: 'Lección', count: report.stageCoverage.lesson },
              {
                key: 'microtraining',
                label: 'Microcap.',
                count: report.stageCoverage.microtraining,
              },
            ].map((stage) => (
              <div
                key={stage.key}
                className="rounded-xl border border-default-token bg-zinc-50 dark:bg-black/20 p-2.5 text-center"
              >
                <div className="text-base font-black text-primary-token">
                  {stage.count}/{report.totalIncidents}
                </div>
                <div className="text-[10px] font-bold uppercase tracking-wider text-secondary-token">
                  {stage.label}
                </div>
              </div>
            ))}
          </div>

          {projectBreakdown.length > 1 && (
            <div className="mb-4 space-y-1.5" data-testid={`${testId}-projects`}>
              <p className="text-[10px] font-bold uppercase tracking-widest text-secondary-token">
                Índice por proyecto
              </p>
              {projectBreakdown.map((proj) => (
                <div
                  key={proj.projectId}
                  className="flex items-center justify-between text-xs rounded-lg border border-default-token px-3 py-1.5"
                >
                  <span className="font-semibold text-primary-token truncate pr-2">
                    {projectNamesById?.[proj.projectId] ?? proj.projectId}
                  </span>
                  <span className="font-black text-secondary-token shrink-0">
                    {proj.closureIndex}/100 ({proj.openChainsCount} abiertas)
                  </span>
                </div>
              ))}
            </div>
          )}

          {report.openChains.length === 0 ? (
            <p className="text-xs font-semibold text-emerald-600 dark:text-emerald-400">
              Todas las cadenas causales ({report.completeChains}/{report.totalIncidents}) están cerradas.
            </p>
          ) : (
            <div className="space-y-2" data-testid={`${testId}-open-chains`}>
              <p className="text-[10px] font-bold uppercase tracking-widest text-secondary-token">
                Cadenas abiertas ({report.openChainsCount})
              </p>
              <ul className="space-y-1.5">
                {report.openChains.map((chain) => (
                  <li
                    key={chain.incidentId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-default-token px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-bold text-primary-token truncate">
                        {chain.incidentTitle}
                      </div>
                      <div className="text-[11px] text-amber-700 dark:text-amber-300">
                        Falta: {chain.nextMissingLabel} ({chain.completionPercent}%)
                      </div>
                    </div>
                    {onNavigate && (
                      <button
                        type="button"
                        onClick={() => onNavigate(chain.actionPath)}
                        className="px-2.5 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider bg-amber-500/15 text-amber-800 dark:text-amber-200 hover:bg-amber-500/25 shrink-0"
                      >
                        {chain.actionLabel}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  );
};
