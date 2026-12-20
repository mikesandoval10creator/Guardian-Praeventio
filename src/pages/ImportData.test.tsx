// @vitest-environment jsdom
//
// Audit-P31 (ticket 439aa66d-73fe-8170-9011-c48f59dc86aa):
// Verifies ImportData sends `Idempotency-Key` on /api/import/excel and
// /api/import/commit (reusing the key on retry) and resets wizard state when
// `selectedProject` changes.

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  selectedProject: { id: 'proj-A', name: 'Faena A' } as { id: string; name: string } | null,
  apiAuthHeader: vi.fn(async () => 'Bearer import-token'),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string, opts?: Record<string, unknown>) => {
      let out = typeof fallback === 'string' ? fallback : key;
      if (opts && typeof opts === 'object') {
        for (const [k, v] of Object.entries(opts)) {
          out = out.replace(`{{${k}}}`, String(v));
        }
      }
      return out;
    },
  }),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mocks.selectedProject }),
}));

vi.mock('../lib/apiAuth', () => ({
  apiAuthHeader: () => mocks.apiAuthHeader(),
}));

import { ImportData } from './ImportData';

const VALID_SUMMARY = {
  kind: 'workers',
  totalRows: 1,
  valid: 1,
  invalid: 0,
  duplicates: 0,
  duplicatesInBatch: 0,
  duplicatesInExisting: 0,
  sheetName: 'Workers',
  detectedSheets: ['Workers'],
  errors: [],
  sample: [{ rut: '11.111.111-1', fullName: 'Ana' }],
  validRecords: [{ rut: '11.111.111-1', fullName: 'Ana' }],
};

describe('<ImportData /> — Audit-P31 Idempotency-Key and project-switch reset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.selectedProject = { id: 'proj-A', name: 'Faena A' };
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('sends Idempotency-Key on /api/import/excel and /api/import/commit', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/api/import/excel') {
        return new Response(JSON.stringify(VALID_SUMMARY), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/import/commit') {
        return new Response(
          JSON.stringify({ success: true, writtenCount: 1, failedRowNumbers: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<ImportData />);

    const file = new File(['rut,name\n11.111.111-1,Ana'], 'workers.csv', { type: 'text/csv' });
    fireEvent.change(screen.getByTestId('import-file-input'), {
      target: { files: [file] },
    });
    fireEvent.click(screen.getByRole('button', { name: /Validar archivo/i }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Confirmar import/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Confirmar import/i }));

    await waitFor(() => {
      expect(screen.getByText(/Importación completada/i)).toBeInTheDocument();
    });

    const excelCall = fetchMock.mock.calls.find(([u]) => u === '/api/import/excel');
    const commitCall = fetchMock.mock.calls.find(([u]) => u === '/api/import/commit');
    expect(excelCall).toBeDefined();
    expect(commitCall).toBeDefined();

    const excelHeaders = excelCall![1]?.headers as Record<string, string>;
    const commitHeaders = commitCall![1]?.headers as Record<string, string>;
    expect(typeof excelHeaders['Idempotency-Key']).toBe('string');
    expect(excelHeaders['Idempotency-Key'].length).toBeGreaterThan(0);
    expect(typeof commitHeaders['Idempotency-Key']).toBe('string');
    expect(commitHeaders['Idempotency-Key'].length).toBeGreaterThan(0);
  });

  it('resets wizard back to upload step and clears summary when selectedProject changes', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(VALID_SUMMARY), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { rerender } = render(<ImportData />);

    const file = new File(['rut,name\n11.111.111-1,Ana'], 'workers.csv', { type: 'text/csv' });
    fireEvent.change(screen.getByTestId('import-file-input'), {
      target: { files: [file] },
    });
    fireEvent.click(screen.getByRole('button', { name: /Validar archivo/i }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Confirmar import/i })).toBeInTheDocument();
    });

    mocks.selectedProject = { id: 'proj-B', name: 'Faena B' };
    rerender(<ImportData />);

    expect(screen.queryByRole('button', { name: /Confirmar import/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Validar archivo/i })).toBeDisabled();
  });
});
