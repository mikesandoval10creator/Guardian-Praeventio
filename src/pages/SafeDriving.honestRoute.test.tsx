// @vitest-environment jsdom
//
// Audit-2026-08-31 regression tests for `<SafeDriving />`:
//   1. First render (route tab) shows NO fabricated destination, ETA, "A tiempo",
//      "Completado" checklist, or invented rain/km 45 alert.
//   2. Expanding checklist ("Ver") shows "Lista de verificación — no registrada"
//      without green checkmarks.
//   3. "Finalizar Ruta" button is disabled and triggers zero fetch calls.
//   4. Photo preview in Report tab displays honest local-only disclosure.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { SafeDriving } from './SafeDriving';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, fallback?: string) => (typeof fallback === 'string' ? fallback : _k),
  }),
}));

vi.mock('framer-motion', () => ({
  motion: new Proxy({}, {
    get: () => (props: Record<string, unknown> & { children?: React.ReactNode }) => {
      const { children, ...rest } = props;
      const safe = Object.fromEntries(
        Object.entries(rest).filter(
          ([k]) => !['initial', 'animate', 'exit', 'transition', 'whileHover', 'whileTap'].includes(k),
        ),
      );
      return <div {...(safe as Record<string, unknown>)}>{children}</div>;
    },
  }),
}));

vi.mock('@react-google-maps/api', () => ({
  useJsApiLoader: () => ({ isLoaded: false }),
  GoogleMap: () => null,
}));

vi.mock('../components/maps/mapConfig', () => ({
  getMapLoaderConfig: () => ({}),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({
    selectedProject: { id: 'proj-1', name: 'Faena Norte', country: 'CL' },
  }),
}));
vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({ nodes: [] }),
}));

vi.mock('../lib/apiAuth', () => ({
  apiAuthHeader: vi.fn(async () => 'Bearer test'),
}));

vi.mock('../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('../components/drivingSafety/DriverScoringTabs', () => ({
  DriverScoringTabs: () => null,
}));

vi.mock('../components/drivingSafety/VehicleDocsTab', () => ({
  VehicleDocsTab: () => null,
}));

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('<SafeDriving /> — honest empty states & disabled unsupported controls', () => {
  it('renders honest empty states on route tab with zero fabricated destination, ETA, checklist, or weather alert', () => {
    render(<SafeDriving />);

    expect(screen.queryByText(/Planta Industrial Norte/i)).toBeNull();
    expect(screen.queryByText(/1h 45m/i)).toBeNull();
    expect(screen.queryByText(/A tiempo/i)).toBeNull();
    expect(screen.queryByText(/^Completado$/i)).toBeNull();
    expect(screen.queryByText(/lluvia ligera/i)).toBeNull();
    expect(screen.queryByText(/km 45/i)).toBeNull();

    expect(screen.getByTestId('safe-driving-destination').textContent).toBe('Sin destino asignado');
    expect(screen.getByTestId('safe-driving-eta').textContent).toBe('Sin estimación');
    expect(screen.getByTestId('safe-driving-eta-status').textContent).toBe('Sin estado');
    expect(screen.getByTestId('safe-driving-eta-status').className).not.toContain('emerald');
    expect(screen.getByTestId('safe-driving-checklist-status').textContent).toBe('Sin checklist');
    expect(screen.getByTestId('safe-driving-route-alert').textContent).toContain('Sin alertas de ruta');
  });

  it('expanding checklist shows "Lista de verificación — no registrada" without green checkmarks', () => {
    render(<SafeDriving />);
    fireEvent.click(screen.getByText('Ver'));

    const detail = screen.getByTestId('safe-driving-checklist-detail');
    expect(detail.textContent).toContain('Lista de verificación — no registrada');
    expect(detail.innerHTML).not.toContain('text-emerald');
  });

  it('disables "Finalizar Ruta" button and does not dispatch any fetch on click', () => {
    render(<SafeDriving />);
    const finishBtn = screen.getByTestId('safe-driving-finish-route') as HTMLButtonElement;
    expect(finishBtn.disabled).toBe(true);
    expect(finishBtn.getAttribute('aria-disabled')).toBe('true');

    fireEvent.click(finishBtn);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows honest local-only photo preview disclosure in Report tab', async () => {
    // jsdom has no object-URL implementation; without this spy the handler's
    // URL.createObjectURL call can throw in CI's jsdom build and the preview
    // state never lands (the sibling P0 test spies the same way).
    const createObjUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-photo');
    const revokeObjUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    try {
      render(<SafeDriving />);
      fireEvent.click(screen.getByText('Reportar Incidente'));

      const file = new File(['img'], 'danio.jpg', { type: 'image/jpeg' });
      fireEvent.change(screen.getByTestId('safe-driving-photo-input'), {
        target: { files: [file] },
      });

      const preview = await screen.findByTestId('safe-driving-photo-preview');
      expect(preview.textContent).toContain('danio.jpg');
      expect(preview.textContent).toContain('Vista previa local — no se envía con el reporte');
    } finally {
      createObjUrl.mockRestore();
      revokeObjUrl.mockRestore();
    }
  });
});
