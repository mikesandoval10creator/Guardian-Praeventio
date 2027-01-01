// Praeventio Guard — OLA 3 · Z5-bis (Síntesis Causal Pre-Turno).
//
// Bloque determinístico sin LLM que muestra cadenas de riesgo activas del
// proyecto derivadas del grafo ZK (Z5). Se oculta limpiamente si no hay
// cadenas activas.

import React, { useMemo } from 'react';
import { AlertTriangle, ArrowRight, GitBranch } from 'lucide-react';
import type { RiskNode } from '../../types';
import {
  synthesizePreShiftCausalChains,
  type CausalChainSeverity,
} from '../../services/zettelkasten/causalSynthesis';

export interface PreShiftCausalSynthesisPanelProps {
  nodes: ReadonlyArray<RiskNode>;
  projectId?: string;
  testId?: string;
}

function severityBadgeClass(severity: CausalChainSeverity): string {
  if (severity === 'critical') {
    return 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30';
  }
  if (severity === 'high') {
    return 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30';
  }
  return 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30';
}

function severityLabel(severity: CausalChainSeverity): string {
  if (severity === 'critical') return 'Crítica';
  if (severity === 'high') return 'Alta';
  return 'Media';
}

export const PreShiftCausalSynthesisPanel: React.FC<
  PreShiftCausalSynthesisPanelProps
> = ({ nodes, projectId, testId = 'preshift-causal-synthesis' }) => {
  const synthesis = useMemo(
    () => synthesizePreShiftCausalChains(nodes, { projectId }),
    [nodes, projectId],
  );

  if (synthesis.totalActiveChains === 0 || !synthesis.headline) {
    return null;
  }

  return (
    <section
      data-testid={testId}
      aria-label="Síntesis causal pre-turno"
      className="rounded-2xl border border-amber-500/30 bg-amber-500/5 p-4 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-amber-700 dark:text-amber-300">
          <GitBranch className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>Síntesis Causal Pre-Turno ({synthesis.totalActiveChains})</span>
        </div>
        <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800 dark:text-amber-200">
          <AlertTriangle className="w-3 h-3" aria-hidden="true" />
          Grafo determinístico
        </span>
      </div>

      <p
        data-testid={`${testId}-headline`}
        className="text-sm font-semibold text-primary-token"
      >
        {synthesis.headline}
      </p>

      <ul className="space-y-2">
        {synthesis.chains.map((chain) => (
          <li
            key={chain.id}
            data-testid={`${testId}-chain`}
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-default-token bg-surface px-3 py-2 text-xs"
          >
            <div className="flex items-center gap-2 min-w-0">
              <span
                className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase ${severityBadgeClass(chain.severity)}`}
              >
                {severityLabel(chain.severity)}
              </span>
              <span className="text-primary-token">{chain.summary}</span>
            </div>
            <a
              href={chain.actionPath}
              className="inline-flex items-center gap-1 text-xs font-semibold text-amber-700 dark:text-amber-300 hover:underline shrink-0"
            >
              <span>{chain.actionLabel}</span>
              <ArrowRight className="w-3 h-3" aria-hidden="true" />
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
};

export default PreShiftCausalSynthesisPanel;
