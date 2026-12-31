// @vitest-environment jsdom
//
// Praeventio Guard — LoneWorkerMonitor START-session & END-session (ADR 0026)
// audit tests (block #4 + Audit-P37 ticket 439aa66d-73fe-8170-9cb2-f9d2a4fee4cd).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { LoneWorkerMonitor } from './LoneWorkerMonitor';
import type { LoneWorkerSession } from '../services/loneWorker/loneWorkerService';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fb?: unknown, opts?: Record<string, unknown>) => {
      const base =
        typeof fb === 'string'
          ? fb
          : fb && typeof fb === 'object' && 'defaultValue' in (fb as Record<string, unknown>)
            ? String((fb as { defaultValue: unknown }).defaultValue)
            : key;
      let out = String(base);
      const interp =
        opts && typeof opts === 'object'
          ? opts
          : fb && typeof fb === 'object'
            ? (fb as Record<string, unknown>)
            : undefined;
      if (interp) {
        for (const [k, v] of Object.entries(interp)) out = out.replace(`{{${k}}}`, String(v));
      }
      return out;
    },
  }),
}));

let mockUser: { uid: string } | null = { uid: 'worker-1' };
let mockProject: { id: string; name: string } | null = { id: 'proj-1', name: 'Faena Norte' };
let mockOnline = true;
vi.mock('../contexts/FirebaseContext', () => ({ useFirebase: () => ({ user: mockUser }) }));
vi.mock('../contexts/ProjectContext', () => ({ useProject: () => ({ selectedProject: mockProject }) }));
vi.mock('../hooks/useRiskEngine', () => ({ useRiskEngine: () => ({ nodes: [] }) }));
vi.mock('../hooks/useOnlineStatus', () => ({ useOnlineStatus: () => mockOnline }));

vi.mock('../components/loneWorker/LoneWorkerCard', () => ({
  LoneWorkerCard: () => <div data-testid="lwCard" />,
}));

const saveLoneWorkerSession = vi.fn(async (..._a: unknown[]) => undefined);
const patchLoneWorkerSession = vi.fn(async (..._a: unknown[]) => undefined);
let initialSessions: LoneWorkerSession[] = [];
let subscriptionFails = false;
let onSessionData: ((list: LoneWorkerSession[]) => void) | undefined;
let onSessionError: ((error: Error) => void) | undefined;
vi.mock('../services/loneWorker/loneWorkerStore', () => ({
  saveLoneWorkerSession: (...a: unknown[]) => saveLoneWorkerSession(...a),
  patchLoneWorkerSession: (...a: unknown[]) => patchLoneWorkerSession(...a),
  subscribeActiveLoneWorkerSessions: (
    _pid: string,
    onData: (list: LoneWorkerSession[]) => void,
    onError?: (error: Error) => void,
  ) => {
    onSessionData = onData;
    onSessionError = onError;
    if (subscriptionFails) onError?.(new Error('unavailable'));
    else onData(initialSessions);
    return () => undefined;
  },
}));

const startLoneWorkerSessionApi = vi.fn();
const endLoneWorkerSession = vi.fn();
const fetchLoneWorkerAdminOverview = vi.fn(async (..._a: unknown[]) => ({ overview: [] }));
vi.mock('../hooks/useLoneWorker', () => ({
  startLoneWorkerSessionApi: (...a: unknown[]) => startLoneWorkerSessionApi(...a),
  endLoneWorkerSession: (...a: unknown[]) => endLoneWorkerSession(...a),
  fetchLoneWorkerAdminOverview: (...a: unknown[]) => fetchLoneWorkerAdminOverview(...a),
}));

vi.mock('../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

function session(over: Partial<LoneWorkerSession> = {}): LoneWorkerSession {
  return {
    id: 'lws_server_9',
    workerUid: 'worker-1',
    startedAt: '2026-06-14T11:00:00Z',
    checkInIntervalMin: 30,
    checkIns: [],
    status: 'active',
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUser = { uid: 'worker-1' };
  mockProject = { id: 'proj-1', name: 'Faena Norte' };
  mockOnline = true;
  startLoneWorkerSessionApi.mockResolvedValue({ session: session() });
  endLoneWorkerSession.mockResolvedValue({
    session: session({ id: 'lws_ended_999999', status: 'ended', endedAt: '2026-06-14T12:00:00Z' }),
  });
  fetchLoneWorkerAdminOverview.mockResolvedValue({ overview: [] });
  saveLoneWorkerSession.mockResolvedValue(undefined);
  initialSessions = [];
  subscriptionFails = false;
});

afterEach(async () => { await act(async () => cleanup()); });

async function openFormAndSubmit() {
  fireEvent.click(await screen.findByRole('button', { name: /^Iniciar sesión$/ }));
  fireEvent.click(await screen.findByRole('button', { name: /^Iniciar$/ }));
}

describe('<LoneWorkerMonitor /> start-session audit', () => {
  it('hides the previous project sessions on failed reads and retries without claiming an empty project', async () => {
    initialSessions = [session({ startedAt: new Date().toISOString() })];
    const view = render(<LoneWorkerMonitor />);
    expect(screen.getByTestId('lwCard')).toBeInTheDocument();
    mockProject = { id: 'proj-2', name: 'Faena Sur' };
    subscriptionFails = true;
    await act(async () => view.rerender(<LoneWorkerMonitor />));
    expect(screen.queryByTestId('lwCard')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('No pudimos cargar');
    expect(screen.queryByText('No hay trabajadores solitarios activos en este proyecto.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Iniciar sesión$/ })).toBeDisabled();
    subscriptionFails = false;
    initialSessions = [];
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Reintentar' })));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('No hay trabajadores solitarios activos en este proyecto.')).toBeInTheDocument();
  });

  it('ignores data and errors from the previously selected project', async () => {
    const view = render(<LoneWorkerMonitor />);
    const staleData = onSessionData;
    const staleError = onSessionError;
    mockProject = { id: 'proj-2', name: 'Faena Sur' };
    initialSessions = [session({ startedAt: new Date().toISOString() })];
    await act(async () => view.rerender(<LoneWorkerMonitor />));
    await act(async () => { staleData?.([]); staleError?.(new Error('unavailable')); });
    expect(screen.getByTestId('lwCard')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('start goes through the AUDITED route FIRST, then persists the returned session', async () => {
    startLoneWorkerSessionApi.mockResolvedValueOnce({
      session: session({ id: 'lws_server_9', workerUid: 'worker-1' }),
    });
    render(<LoneWorkerMonitor />);
    await openFormAndSubmit();

    await waitFor(() => expect(startLoneWorkerSessionApi).toHaveBeenCalledOnce());
    const [pid, input] = startLoneWorkerSessionApi.mock.calls[0];
    expect(pid).toBe('proj-1');
    expect((input as { checkInIntervalMin: number }).checkInIntervalMin).toBe(30);
    // The canonical session the audited route returned is what gets persisted.
    await waitFor(() => expect(saveLoneWorkerSession).toHaveBeenCalledOnce());
    const [persistPid, persisted] = saveLoneWorkerSession.mock.calls[0];
    expect(persistPid).toBe('proj-1');
    expect((persisted as LoneWorkerSession).id).toBe('lws_server_9');
    expect((persisted as LoneWorkerSession).workerUid).toBe('worker-1');
  });

  it('start BLOCKED by the audited route → no persist (no untraced session)', async () => {
    startLoneWorkerSessionApi.mockRejectedValueOnce(new Error('forbidden'));
    render(<LoneWorkerMonitor />);
    await openFormAndSubmit();

    await waitFor(() => expect(startLoneWorkerSessionApi).toHaveBeenCalled());
    // The audited gate failed → nothing is written to Firestore.
    expect(saveLoneWorkerSession).not.toHaveBeenCalled();
  });
});

describe('<LoneWorkerMonitor /> — Audit-P37 server end-session (ADR 0026) & offline guard', () => {
  it('calls endLoneWorkerSession(projectId, { sessionId }, idempotencyKey) instead of patchLoneWorkerSession and shows returned short id', async () => {
    initialSessions = [
      session({ id: 'lws_active_123456', workerUid: 'worker-1', startedAt: new Date().toISOString() }),
    ];
    endLoneWorkerSession.mockResolvedValueOnce({
      session: session({
        id: 'lws_ended_abcdef99',
        workerUid: 'worker-1',
        status: 'ended',
        endedAt: new Date().toISOString(),
      }),
    });

    render(<LoneWorkerMonitor />);

    const endBtn = await screen.findByRole('button', { name: /Finalizar/i });
    fireEvent.click(endBtn);

    await waitFor(() => expect(endLoneWorkerSession).toHaveBeenCalledTimes(1));
    const [pid, payload, idk] = endLoneWorkerSession.mock.calls[0];
    expect(pid).toBe('proj-1');
    expect(payload).toEqual({ sessionId: 'lws_active_123456' });
    expect(typeof idk).toBe('string');
    expect((idk as string).startsWith('lw-end-lws_active_123456-')).toBe(true);

    // Client-side Firestore patch MUST NOT be called for ending a session.
    expect(patchLoneWorkerSession).not.toHaveBeenCalled();

    // Feedback shows the short id returned by the server (`ended.id.slice(0, 12)`).
    expect(await screen.findByTestId('lone-worker-feedback')).toHaveTextContent('lws_ended_ab');
  });

  it('shows humanized feedback (without raw forbidden_role) and keeps the session list visible on server rejection', async () => {
    initialSessions = [
      session({ id: 'lws_active_777', workerUid: 'worker-1', startedAt: new Date().toISOString() }),
    ];
    endLoneWorkerSession.mockRejectedValueOnce(new Error('forbidden_role'));

    render(<LoneWorkerMonitor />);

    fireEvent.click(await screen.findByRole('button', { name: /Finalizar/i }));

    const fb = await screen.findByTestId('lone-worker-feedback');
    expect(fb.textContent).not.toContain('forbidden_role');
    expect(fb.textContent?.trim().length).toBeGreaterThan(0);
    expect(screen.getByTestId('lwCard')).toBeInTheDocument();
  });

  it('renders offline notice, disables action buttons, and makes 0 endLoneWorkerSession calls when offline', async () => {
    mockOnline = false;
    initialSessions = [
      session({ id: 'lws_offline_1', workerUid: 'worker-1', startedAt: new Date().toISOString() }),
    ];

    render(<LoneWorkerMonitor />);

    expect(screen.getByTestId('lone-worker-offline-notice')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Iniciar sesión$/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Check-in OK/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Pedir ayuda/i })).toBeDisabled();
    const endBtn = screen.getByRole('button', { name: /Finalizar/i });
    expect(endBtn).toBeDisabled();

    fireEvent.click(endBtn);
    await new Promise((r) => setTimeout(r, 20));
    expect(endLoneWorkerSession).not.toHaveBeenCalled();
  });
});
