// @vitest-environment jsdom
// P48-02: the DS 76 contractor form must not present a contractor as accredited
// until certificate evidence is captured.

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, d?: string) => d ?? k }),
}));
vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: null }),
}));
vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({ nodes: [] }),
}));
vi.mock('../components/contractors/ContractorPerformanceDashboard', () => ({
  ContractorPerformanceDashboard: () => null,
}));
vi.mock('../components/contractors/ContractorRiskRanking', () => ({
  ContractorRiskRanking: () => null,
}));

import { MiningContractors } from './MiningContractors';

describe('MiningContractors SGSST accreditation honesty (P48-02)', () => {
  it('defaults to "Sin acreditaci\u00f3n" and does not claim accreditation', () => {
    render(<MiningContractors />);
    const status = screen.getByTestId('sgsst-accreditation-status');
    expect(status.getAttribute('data-status')).toBe('none');
    expect(status.textContent).not.toMatch(/SISTEMA DE GESTI\u00d3N SST ACREDITADO/);
    const select = screen.getByDisplayValue('Sin acreditaci\u00f3n') as HTMLSelectElement;
    expect(select.value).toBe('ninguno');
  });

  it('shows "sin evidencia" when a standard is chosen without certificate', () => {
    render(<MiningContractors />);
    const select = screen.getByDisplayValue('Sin acreditaci\u00f3n') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'iso45001' } });
    const status = screen.getByTestId('sgsst-accreditation-status');
    expect(status.getAttribute('data-status')).toBe('unverified');
    expect(status.textContent).toMatch(/SIN EVIDENCIA DOCUMENTAL/);
  });
});
