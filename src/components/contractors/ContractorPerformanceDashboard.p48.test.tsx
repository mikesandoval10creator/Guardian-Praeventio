// @vitest-environment jsdom
// P48-04: ContractorPerformanceDashboard and ContractorRiskRanking must not
// present zero-hour contractors as TRIR=0 and must surface partial read
// degradation visibly.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ContractorPerformanceResponse } from '../../hooks/useContractorPerformance';

const H = vi.hoisted(() => ({
  response: null as ContractorPerformanceResponse | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, d?: string) => d ?? _k }),
}));

vi.mock('../../hooks/useContractorPerformance', () => ({
  useContractorPerformance: () => ({
    data: H.response,
    loading: false,
    error: null,
    refetch: vi.fn(),
  }),
  captureContractorExposure: vi.fn(),
}));

import { ContractorPerformanceDashboard } from './ContractorPerformanceDashboard';
import { ContractorRiskRanking } from './ContractorRiskRanking';

beforeEach(() => {
  H.response = null;
});

describe('ContractorPerformanceDashboard & ContractorRiskRanking (P48-04)', () => {
  it('renders degraded banner when complete=false and shows "No calculable" for 0-hour rows', () => {
    H.response = {
      period: '2026-12',
      complete: false,
      degradedSources: ['incidents_top'],
      contractors: [
        {
          contractorId: 'c-zero',
          contractorName: 'Contratista Sin Horas',
          totalHoursWorked: 0,
          ratesCalculable: false,
          counts: {
            totalRecordable: 2,
            lostTime: 1,
            restrictedOrTransferred: 0,
            seriousInjuriesAndFatalities: 0,
            fatalities: 0,
            totalLostDays: 3,
          },
          report: null,
        },
      ],
    };

    render(<ContractorPerformanceDashboard projectId="p-1" />);
    expect(screen.getByTestId('contractor-perf-degraded')).toBeTruthy();
    const trirCell = screen.getByTestId('contractor-perf-trir-c-zero');
    expect(trirCell.textContent).toContain('No calculable');
    expect(trirCell.textContent).not.toBe('0');
  });

  it('omits non-calculable rows from ContractorRiskRanking instead of ranking them as TRIR=0', () => {
    H.response = {
      period: '2026-12',
      complete: false,
      degradedSources: ['incidents_nested'],
      contractors: [
        {
          contractorId: 'c-zero',
          contractorName: 'Sin Horas SpA',
          totalHoursWorked: 0,
          ratesCalculable: false,
          counts: {
            totalRecordable: 3,
            lostTime: 1,
            restrictedOrTransferred: 0,
            seriousInjuriesAndFatalities: 0,
            fatalities: 0,
            totalLostDays: 2,
          },
          report: null,
        },
      ],
    };

    render(<ContractorRiskRanking projectId="p-1" period="2026-12" />);
    expect(screen.getByTestId('contractor-ranking-degraded')).toBeTruthy();
    expect(screen.getByTestId('contractor-ranking-omitted')).toBeTruthy();
    expect(screen.queryByText('Sin Horas SpA')).toBeNull();
  });
});
