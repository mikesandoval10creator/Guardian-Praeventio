// Praeventio Guard — Connected risk ranking for contractors.
//
// Makes <ContractorRankingTable /> REAL on screen: it reads the per-contractor
// safety performance from the server hook (TRIR/LTIFR/severity computed
// SERVER-SIDE from REAL incidents + captured man-hours, via
// GET /api/sprint-k/:projectId/contractors/performance) and ranks contractors
// by injury rate. No fabricated rows or rates — when no man-hours are captured
// for the period the roster is genuinely empty and we show an honest empty
// state with a pointer to the capture form above.

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useContractorPerformance } from '../../hooks/useContractorPerformance';
import {
  rankContractorRowsByInjuryRate,
  type ContractorInjuryRates,
} from '../../services/contractors/contractorKpiService.js';
import { ContractorRankingTable } from './ContractorRankingTable.js';
import { humanErrorMessage } from '../../lib/humanError';


interface ContractorRiskRankingProps {
  projectId: string | null;
  /** Reporting period as 'YYYY-MM'; defaults to the current month. */
  period?: string;
  onContractorClick?: (id: string) => void;
}

function currentPeriod(): string {
  const now = new Date();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  return `${now.getFullYear()}-${m}`;
}

export function ContractorRiskRanking({
  projectId,
  period,
  onContractorClick,
}: ContractorRiskRankingProps) {
  const { t } = useTranslation();
  const [resolvedPeriod] = useState(() => period ?? currentPeriod());
  const { data, loading, error } = useContractorPerformance(
    projectId,
    period ?? resolvedPeriod,
  );

  const { ranked, omittedNonCalculable } = useMemo(() => {
    const all = data?.contractors ?? [];
    const rows: ContractorInjuryRates[] = all.flatMap((c) => {
      if (!c.report || c.ratesCalculable === false || c.totalHoursWorked <= 0) {
        return [];
      }
      return [
        {
          contractorId: c.contractorId,
          contractorName: c.contractorName,
          trir: c.report.trir,
          severityRate: c.report.severityRate,
        },
      ];
    });
    return {
      ranked: rankContractorRowsByInjuryRate(rows),
      omittedNonCalculable: all.length - rows.length,
    };
  }, [data]);

  if (!projectId) {
    return (
      <div
        data-testid="contractor-ranking-no-project"
        className="rounded-2xl border border-dashed border-default-token p-6 text-center text-xs text-secondary-token"
      >
        {t(
          'contractorRanking.noProject',
          'Selecciona un proyecto para ver el ranking de contratistas por riesgo.',
        )}
      </div>
    );
  }

  if (loading) {
    return (
      <div
        data-testid="contractor-ranking-loading"
        className="rounded-2xl border border-default-token p-6 text-center text-xs text-secondary-token"
      >
        {t('contractorRanking.loading', 'Cargando ranking de contratistas…')}
      </div>
    );
  }

  if (error) {
    return (
      <div
        data-testid="contractor-ranking-error"
        className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-center text-xs text-amber-700 dark:text-amber-400"
      >
        {t('contractorRanking.error', 'No se pudo cargar el ranking')} ({humanErrorMessage(error.message)}).
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {(data?.complete === false || (data?.degradedSources?.length ?? 0) > 0) && (
        <div
          data-testid="contractor-ranking-degraded"
          className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-800 dark:text-amber-300"
        >
          {t(
            'contractorPerf.degradedWarning',
            'Lectura parcial de incidentes: algunas fuentes no respondieron, por lo que las tasas podrían estar subestimadas.',
          )}
        </div>
      )}
      {omittedNonCalculable > 0 && (
        <div
          data-testid="contractor-ranking-omitted"
          className="rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-2 text-xs text-amber-700 dark:text-amber-300"
        >
          {t(
            'contractorRanking.omittedNonCalculable',
            'Se omitieron contratistas sin horas válidas (> 0) porque su tasa no es calculable.',
          )}
        </div>
      )}
      <ContractorRankingTable ranked={ranked} onContractorClick={onContractorClick} />
    </div>
  );
}

export default ContractorRiskRanking;
