// @vitest-environment jsdom
//
// P1 [VIDA] — Evacuation route shape guard tests (ticket 438aa66d-73fe-81a2-81f6-d896b1294efb).
//
// Prevents the runtime ErrorBoundary crash ("SISTEMA INTERRUMPIDO"):
//   TypeError: Cannot read properties of undefined (reading 'map') at Evacuation.tsx:761
//
// Covers:
//   - Normal structured route response → renders instructions, ETA, alert level
//   - Degraded string response (SLM fallback) → normalizes into instructions without crash
//   - Null / undefined response → honest no-route state without crash
//   - Partial object missing `instrucciones` (e.g. `{}` or E2E mock `{ ok: true, mock: true, source: 'e2e-mode' }`) → honest no-route state without crash

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  selectedProject: {
    id: 'proj-1',
    name: 'Faena Central',
    industry: 'Minería',
    coordinates: { lat: -33.4489, lng: -70.6693 },
  } as {
    id: string;
    name: string;
    industry?: string;
    coordinates?: { lat: number; lng: number };
  } | null,
  nodes: [] as Array<{ id: string; type: string; title: string; description: string; metadata?: Record<string, unknown> }>,
  isOnline: true,
  calculateDynamicEvacuationRoute: vi.fn(),
  generateEmergencyPlan: vi.fn(),
  triggerEmergency: vi.fn(),
  addNode: vi.fn(),
  addDoc: vi.fn(),
  idbGet: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: string | { defaultValue?: string; name?: string }) => {
      if (typeof opts === 'string') return opts;
      if (opts && typeof opts === 'object' && typeof opts.defaultValue === 'string') {
        return opts.defaultValue.replace('{{name}}', opts.name ?? '');
      }
      return _key;
    },
  }),
}));

vi.mock('framer-motion', () => {
  const Pass = ({ children, ...rest }: { children?: React.ReactNode }) =>
    React.createElement('div', rest, children);
  return {
    motion: new Proxy({}, { get: () => Pass }),
    AnimatePresence: ({ children }: { children?: React.ReactNode }) => children,
  };
});

vi.mock('@react-google-maps/api', () => ({
  useJsApiLoader: () => ({ isLoaded: false }),
  GoogleMap: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', { 'data-testid': 'mock-google-map' }, children),
  OverlayView: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  DirectionsService: () => null,
  DirectionsRenderer: () => null,
}));

vi.mock('../components/maps/mapConfig', () => ({
  getMapLoaderConfig: () => ({ id: 'test-map', googleMapsApiKey: '' }),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mocks.selectedProject }),
}));

vi.mock('../contexts/UniversalKnowledgeContext', () => ({
  useUniversalKnowledge: () => ({ nodes: mocks.nodes, loading: false }),
}));

vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({ addNode: mocks.addNode }),
}));

vi.mock('../hooks/useFirestoreCollection', () => ({
  useFirestoreCollection: () => ({ data: [] }),
}));

vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => mocks.isOnline,
}));

vi.mock('../contexts/EmergencyContext', () => ({
  useEmergency: () => ({ triggerEmergency: mocks.triggerEmergency }),
}));

vi.mock('../hooks/useSeismicMonitor', () => ({
  useSeismicMonitor: () => ({ criticalAlert: null }),
}));

vi.mock('../hooks/useSlmOffline', () => ({
  useSlmOffline: () => ({
    generate: vi.fn(),
    status: 'idle',
    slmAvailable: false,
  }),
}));

vi.mock('idb-keyval', () => ({
  get: (...args: unknown[]) => mocks.idbGet(...args),
}));

vi.mock('../services/firebase', () => ({
  db: { __brand: 'mock-db' },
  collection: vi.fn((_db: unknown, path: string) => ({ path })),
  addDoc: (...args: unknown[]) => mocks.addDoc(...args),
  serverTimestamp: () => 'SERVER_TS',
  query: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
  where: vi.fn(),
}));

vi.mock('../services/geminiService', () => ({
  calculateDynamicEvacuationRoute: (...args: unknown[]) =>
    mocks.calculateDynamicEvacuationRoute(...args),
  generateEmergencyPlan: (...args: unknown[]) => mocks.generateEmergencyPlan(...args),
}));

vi.mock('../utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { Evacuation, normalizeDynamicEvacuationRoute } from './Evacuation';

describe('normalizeDynamicEvacuationRoute', () => {
  it('returns null for null, undefined, empty object, and E2E mock without instrucciones', () => {
    expect(normalizeDynamicEvacuationRoute(null)).toBeNull();
    expect(normalizeDynamicEvacuationRoute(undefined)).toBeNull();
    expect(normalizeDynamicEvacuationRoute({})).toBeNull();
    expect(
      normalizeDynamicEvacuationRoute({ ok: true, mock: true, source: 'e2e-mode' }),
    ).toBeNull();
    expect(normalizeDynamicEvacuationRoute('   ')).toBeNull();
  });

  it('normalizes a degraded string fallback into an instrucciones array', () => {
    const res = normalizeDynamicEvacuationRoute('Salir por portón sur\nReunirse en patio 2');
    expect(res).not.toBeNull();
    expect(res?.instrucciones).toEqual(['Salir por portón sur', 'Reunirse en patio 2']);
    expect(res?.rutasBloqueadas).toEqual([]);
    expect(res?.startPoint).toBeNull();
    expect(res?.endPoint).toBeNull();
  });
});

describe('Evacuation — route shape guard (P136)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.nodes = [];
    mocks.isOnline = true;
    mocks.idbGet.mockResolvedValue(null);
    mocks.triggerEmergency.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it('renders instructions, ETA, and alert level for a valid structured aiRoute', async () => {
    mocks.calculateDynamicEvacuationRoute.mockResolvedValue({
      rutaSegura: 'Ruta Norte Segura',
      rutasBloqueadas: ['R1'],
      tiempoEstimado: '3 min',
      nivelAlerta: 'Rojo',
      instrucciones: ['Mantener la calma', 'Salir por acceso sur'],
      puntoEncuentroNombre: 'Zona Segura Sur',
      startPoint: { lat: -33.4489, lng: -70.6693 },
      endPoint: { lat: -33.45, lng: -70.67 },
    });

    render(<Evacuation />);
    fireEvent.click(screen.getByRole('button', { name: /Recalcular Ruta/i }));

    await waitFor(() => {
      expect(screen.getByTestId('evacuation-instructions-list')).toBeInTheDocument();
    });

    expect(screen.getByTestId('evacuation-meeting-point').textContent).toBe('Zona Segura Sur');
    expect(screen.getByTestId('evacuation-eta').textContent).toBe('3 min');
    expect(screen.getByTestId('evacuation-primary-instruction')).toHaveTextContent(
      'Mantener la calma',
    );
    expect(screen.getByText('Salir por acceso sur')).toBeInTheDocument();
  });

  it('renders safely without crashing when the route response is a degraded string (SLM fallback)', async () => {
    mocks.calculateDynamicEvacuationRoute.mockResolvedValue(
      'Evacuar por pasillo este\nDirigirse a zona segura',
    );

    render(<Evacuation />);
    fireEvent.click(screen.getByRole('button', { name: /Recalcular Ruta/i }));

    await waitFor(() => {
      expect(screen.getByTestId('evacuation-instructions-list')).toBeInTheDocument();
    });

    expect(screen.getByTestId('evacuation-primary-instruction')).toHaveTextContent(
      'Evacuar por pasillo este',
    );
    expect(screen.getByText('Dirigirse a zona segura')).toBeInTheDocument();
  });

  it('renders honest no-route state without crashing when calculateDynamicEvacuationRoute returns null', async () => {
    mocks.calculateDynamicEvacuationRoute.mockResolvedValue(null);

    render(<Evacuation />);
    fireEvent.click(screen.getByRole('button', { name: /Recalcular Ruta/i }));

    await waitFor(() => {
      expect(mocks.calculateDynamicEvacuationRoute).toHaveBeenCalledTimes(1);
    });

    expect(screen.queryByTestId('evacuation-instructions-list')).not.toBeInTheDocument();
    expect(screen.getByTestId('evacuation-meeting-point').textContent).toBe('Sin ruta disponible');
    expect(screen.getByTestId('evacuation-eta').textContent).toBe('--:--');
  });

  it('does not crash when response is an object missing instrucciones (empty {} or E2E mock)', async () => {
    mocks.calculateDynamicEvacuationRoute.mockResolvedValue({
      ok: true,
      mock: true,
      source: 'e2e-mode',
    });

    render(<Evacuation />);
    fireEvent.click(screen.getByRole('button', { name: /Recalcular Ruta/i }));

    await waitFor(() => {
      expect(mocks.calculateDynamicEvacuationRoute).toHaveBeenCalledTimes(1);
    });

    expect(screen.queryByTestId('evacuation-instructions-list')).not.toBeInTheDocument();
    expect(screen.getByTestId('evacuation-meeting-point').textContent).toBe('Sin ruta disponible');

    // Also test empty object `{}` on a subsequent recalculation.
    mocks.calculateDynamicEvacuationRoute.mockResolvedValue({});
    fireEvent.click(screen.getByRole('button', { name: /Recalcular Ruta/i }));

    await waitFor(() => {
      expect(mocks.calculateDynamicEvacuationRoute).toHaveBeenCalledTimes(2);
    });

    expect(screen.queryByTestId('evacuation-instructions-list')).not.toBeInTheDocument();
    expect(screen.getByTestId('evacuation-meeting-point').textContent).toBe('Sin ruta disponible');
  });
});
