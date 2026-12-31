// @vitest-environment jsdom
//
// P1 [VIDA] — Evacuation route shape guard + Audit-P23 tests
// (tickets 438aa66d-73fe-81a2-81f6-d896b1294efb & 439aa66d-73fe-81f0-ba08-e92991b254ae).

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import type { EmergencyDeliveryStatus } from '../services/emergency/emergencyDeliveryOutbox';
import { NodeType, type RiskNode } from '../types';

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
  nodes: [] as Array<{ id: string; projectId?: string; type: string; title: string; description: string; metadata?: Record<string, unknown> }>,
  isOnline: true,
  calculateDynamicEvacuationRoute: vi.fn(),
  generateEmergencyPlan: vi.fn(),
  slmGenerate: vi.fn(),
  triggerEmergency: vi.fn(),
  emergencyDeliveryStatus: null as EmergencyDeliveryStatus | null,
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
  useEmergency: () => ({
    triggerEmergency: mocks.triggerEmergency,
    emergencyDeliveryStatus: mocks.emergencyDeliveryStatus,
  }),
}));

vi.mock('../hooks/useSeismicMonitor', () => ({
  useSeismicMonitor: () => ({ criticalAlert: null }),
}));

vi.mock('../hooks/useSlmOffline', () => ({
  useSlmOffline: () => ({
    generate: (...args: unknown[]) => mocks.slmGenerate(...args),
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

describe('Evacuation — route shape guard (P136) + Audit-P23', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.selectedProject = {
      id: 'proj-1',
      name: 'Faena Central',
      industry: 'Minería',
      coordinates: { lat: -33.4489, lng: -70.6693 },
    };
    mocks.nodes = [];
    mocks.isOnline = true;
    mocks.emergencyDeliveryStatus = null;
    mocks.idbGet.mockResolvedValue(null);
    mocks.triggerEmergency.mockResolvedValue(undefined);
    mocks.slmGenerate.mockResolvedValue('Plan de evacuación generado');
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

    mocks.calculateDynamicEvacuationRoute.mockResolvedValue({});
    fireEvent.click(screen.getByRole('button', { name: /Recalcular Ruta/i }));

    await waitFor(() => {
      expect(mocks.calculateDynamicEvacuationRoute).toHaveBeenCalledTimes(2);
    });

    expect(screen.queryByTestId('evacuation-instructions-list')).not.toBeInTheDocument();
    expect(screen.getByTestId('evacuation-meeting-point').textContent).toBe('Sin ruta disponible');
  });

  it('blocks manual alarm without selectedProject (0 triggerEmergency calls + visible alert)', async () => {
    mocks.selectedProject = null;
    render(<Evacuation />);

    fireEvent.click(screen.getByTestId('evacuation-manual-alarm-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('evacuation-alarm-error')).toBeInTheDocument();
    });
    expect(mocks.triggerEmergency).not.toHaveBeenCalled();
  });

  it('passes selected emergency type to triggerEmergency instead of hardcoded sismo', async () => {
    render(<Evacuation />);

    fireEvent.change(screen.getByTestId('evacuation-alarm-type'), {
      target: { value: 'incendio' },
    });
    fireEvent.click(screen.getByTestId('evacuation-manual-alarm-btn'));

    await waitFor(() => {
      expect(mocks.triggerEmergency).toHaveBeenCalledWith('incendio', 'proj-1');
    });
  });

  it('renders emergencyDeliveryStatus for pending, accepted, and failed states', () => {
    mocks.emergencyDeliveryStatus = {
      clientEventId: 'ev-1',
      operation: 'activation',
      projectId: 'proj-1',
      status: 'pending',
      queued: true,
    };
    const { rerender } = render(<Evacuation />);
    expect(screen.getByTestId('evacuation-delivery-status').textContent).toMatch(/pendiente/i);

    mocks.emergencyDeliveryStatus = {
      clientEventId: 'ev-1',
      operation: 'activation',
      projectId: 'proj-1',
      status: 'accepted',
      queued: false,
      ack: { accepted: true, persisted: true, delivered: true, serverEventId: 'ev-1' },
    };
    rerender(<Evacuation />);
    expect(screen.getByTestId('evacuation-delivery-status').textContent).toMatch(/confirmada por servidor/i);

    mocks.emergencyDeliveryStatus = {
      clientEventId: 'ev-1',
      operation: 'activation',
      projectId: 'proj-1',
      status: 'failed',
      queued: false,
      failureKind: 'server',
      error: 'HTTP 500',
    };
    rerender(<Evacuation />);
    expect(screen.getByTestId('evacuation-delivery-status').textContent).toMatch(/no confirmada/i);
  });

  it('clears loaded route and emergency plan when selectedProject changes', async () => {
    mocks.calculateDynamicEvacuationRoute.mockResolvedValue({
      rutaSegura: 'Ruta Norte',
      rutasBloqueadas: [],
      tiempoEstimado: '2 min',
      nivelAlerta: 'Amarillo',
      instrucciones: ['Salir por puerta norte'],
      puntoEncuentroNombre: 'Patio Norte',
      startPoint: null,
      endPoint: null,
    });
    mocks.slmGenerate.mockResolvedValue('Procedimiento de evacuación Faena Central');

    const { rerender } = render(<Evacuation />);

    fireEvent.click(screen.getByRole('button', { name: /Recalcular Ruta/i }));
    await waitFor(() => {
      expect(screen.getByTestId('evacuation-instructions-list')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Generar Plan de Emergencia/i }));
    await waitFor(() => {
      expect(screen.getByText('Procedimiento de evacuación Faena Central')).toBeInTheDocument();
    });

    // Switch project → route & plan from proj-1 MUST disappear.
    mocks.selectedProject = {
      id: 'proj-2',
      name: 'Faena Sur',
      industry: 'Construcción',
      coordinates: { lat: -36.8, lng: -73.0 },
    };
    rerender(<Evacuation />);

    expect(screen.queryByTestId('evacuation-instructions-list')).not.toBeInTheDocument();
    expect(screen.queryByText('Procedimiento de evacuación Faena Central')).not.toBeInTheDocument();
  });

  it('surfaces visible planError alert when slmOffline.generate rejects', async () => {
    mocks.slmGenerate.mockRejectedValueOnce(new Error('network_unavailable'));

    render(<Evacuation />);
    fireEvent.click(screen.getByRole('button', { name: /Generar Plan de Emergencia/i }));

    await waitFor(() => {
      expect(screen.getByTestId('evacuation-plan-error')).toBeInTheDocument();
    });
  });
});

describe('<Evacuation /> ZK summary receiver', () => {
  const makeNode = (
    id: string,
    projectId: string,
    canonicalKind: string,
    useSourceType = false,
  ): RiskNode => ({
    id,
    projectId,
    type: NodeType.EMERGENCY,
    title: id,
    description: '',
    tags: [],
    connections: [],
    metadata: useSourceType ? { sourceType: canonicalKind } : { canonicalKind },
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
  });

  it('hides evacuation-zk-summary when there are no matching ZK nodes', async () => {
    const { Evacuation } = await import('./Evacuation');
    mocks.nodes = [makeNode('n-other', 'proj-1', 'permit-issued')];
    render(<Evacuation />);
    expect(screen.queryByTestId('evacuation-zk-summary')).toBeNull();
  });

  it('renders evacuation-zk-summary isolated to the selected project', async () => {
    const { Evacuation } = await import('./Evacuation');
    mocks.nodes = [
      makeNode('p1', 'proj-1', 'evacuation-triggered'),
      makeNode('d1', 'proj-1', 'medevac-dispatched', true),
      makeNode('s1', 'proj-1', 'site-punto-encuentro'),
      makeNode('s2', 'proj-1', 'site-via-evacuacion'),
      makeNode('x1', 'proj-2', 'lockdown-triggered'),
    ];
    render(<Evacuation />);
    const strip = screen.getByTestId('evacuation-zk-summary');
    expect(strip.textContent).toContain('Protocolos: 1');
    expect(strip.textContent).toContain('Despachos rescate/Medevac: 1');
    expect(strip.textContent).toContain('Puntos/Vías seguras: 2');
  });

  it('summarizeEvacuationZkNodes returns zeros without projectId and ignores unrelated kinds', async () => {
    const { summarizeEvacuationZkNodes } = await import('./Evacuation');
    const nodes = [
      makeNode('p1', 'proj-1', 'evacuation-completed'),
      makeNode('u1', 'proj-1', 'near-miss'),
    ];
    expect(summarizeEvacuationZkNodes(nodes, null)).toEqual({
      protocols: 0,
      dispatches: 0,
      safeSites: 0,
      total: 0,
    });
    expect(summarizeEvacuationZkNodes(nodes, 'proj-1')).toEqual({
      protocols: 1,
      dispatches: 0,
      safeSites: 0,
      total: 1,
    });
  });
});
