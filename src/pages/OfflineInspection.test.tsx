// @vitest-environment jsdom
//
// Praeventio Guard — Fase F.6 page wrapper tests.
//
// Smoke tests for `<OfflineInspection />`:
//   1. Empty state when no project is selected.
//   2. Loading state from the hook.
//   3. Error state from the hook surfaces with message.
//   4. List render: inspection cards visible with template + status + obs count.
//   5. Filter switching updates the hook call args (En curso → Completadas → Todas).
//   6. "Nueva inspección" CTA opens modal + calls startInspection on confirm.
//   7. Clicking a card opens the detail modal + adding a note calls addObservation.
//   8. P42-03: photo capture stores the Blob in outbox, uploads to project-scoped
//      Storage, sends real Storage path (never file name), and survives failure/remount.
//   9. P42-06: structured ApiError 409 detection (observation_id_conflict rekey,
//      inspection_already_completed dead-letter), exponential backoff, and manual retry.
//  10. P42-02: durable offline completion queue, start-pending guard, ordered
//      flush on reconnect, and 409 inspection_already_completed → synced.
//
// Hermetic: hooks, contexts and online status are mocked so the test
// has no fetch, no Firestore, no router state. Pattern mirrors
// `CorrectiveActions.test.tsx` and `DrillsManager.test.tsx`.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { OfflineInspection } from './OfflineInspection';
import {
  ApiError,
  errorCodeOf,
  readJsonResponse,
} from '../lib/humanError';
import type {
  InspectionRecord,
  InspectionsResponse,
} from '../hooks/useOfflineInspections';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (
      _k: string,
      fallback?: string | Record<string, unknown>,
      opts?: Record<string, unknown>,
    ) => {
      if (typeof fallback === 'string') {
        if (opts && typeof opts === 'object') {
          let out = fallback;
          for (const [key, val] of Object.entries(opts)) {
            out = out.replace(`{{${key}}}`, String(val));
          }
          return out;
        }
        return fallback;
      }
      return _k;
    },
  }),
}));

type MockState = {
  data: InspectionsResponse | null;
  loading: boolean;
  error: Error | null;
  refetch: () => void;
};

let mockSelectedProject: { id: string; name: string } | null = null;
let mockIsOnline = true;
let mockResp: MockState;
let lastHookOpts: { status?: string } | null = null;
const refetchSpy = vi.fn();
const startInspectionSpy = vi.fn();
const addObservationSpy = vi.fn();
const completeInspectionSpy = vi.fn();

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mockSelectedProject }),
}));

vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => mockIsOnline,
}));

vi.mock('../hooks/useOfflineInspections', () => ({
  useInspections: (_pid: string | null, opts?: { status?: string }) => {
    lastHookOpts = opts ?? {};
    return mockResp;
  },
  startInspection: (...args: unknown[]) => startInspectionSpy(...args),
  addObservation: (...args: unknown[]) => addObservationSpy(...args),
  completeInspection: (...args: unknown[]) => completeInspectionSpy(...args),
}));

vi.mock('../services/firebase', () => ({
  auth: { currentUser: { uid: 'u_inspector' } },
  storage: {},
  ref: vi.fn(),
  uploadBytes: vi.fn(),
}));

const uploadInspectionPhotoSpy = vi.fn();
vi.mock('../services/inspections/inspectionPhotoUpload', () => ({
  uploadInspectionPhoto: (...args: unknown[]) =>
    uploadInspectionPhotoSpy(...args),
}));

const enqueueInspectionStartSpy = vi.fn();
const enqueueObservationSpy = vi.fn();
const enqueueCompletionSpy = vi.fn();
const markInspectionSyncedSpy = vi.fn();
const markInspectionFailedSpy = vi.fn();
const markObservationPhotoUploadedSpy = vi.fn();
const markObservationSyncedSpy = vi.fn();
const markObservationFailedSpy = vi.fn();
const markCompletionSyncedSpy = vi.fn();
const markCompletionFailedSpy = vi.fn();
const rekeyObservationSpy = vi.fn();
const retryObservationSpy = vi.fn();
const retryCompletionSpy = vi.fn();
let mockPendingInspections: Array<{
  id: string;
  projectId?: string;
  templateId?: string;
  responsibleUid?: string;
  startedAt?: string;
}> = [];
let mockPendingObservations: Array<{
  observationId: string;
  inspectionId: string;
  projectId?: string;
  notes?: string;
  recordedAt?: string;
  status?: 'pending' | 'synced' | 'failed' | 'dead';
  attempts?: number;
  lastError?: string;
  nextAttemptAt?: number;
  deadLetterAt?: number;
  photoBlob?: Blob;
  photoUploadedPath?: string;
  photoStoragePath?: string;
}> = [];
let mockPendingCompletions: Array<{
  id: string;
  projectId: string;
  inspectionId: string;
  completedAt: string;
  status: 'pending' | 'synced' | 'failed' | 'dead';
  attempts: number;
  lastError?: string;
  nextAttemptAt?: number;
  deadLetterAt?: number;
  syncedAt?: number;
}> = [];
const acquireFlushLockSpy = vi.fn();
const releaseFlushLockSpy = vi.fn();
const clearOutboxForOtherUsersSpy = vi.fn();
vi.mock('../services/inspections/inspectionOutbox', () => ({
  MAX_OBSERVATION_ATTEMPTS: 5,
  acquireFlushLock: (...args: unknown[]) => acquireFlushLockSpy(...args),
  releaseFlushLock: (...args: unknown[]) => releaseFlushLockSpy(...args),
  clearOutboxForOtherUsers: (...args: unknown[]) =>
    clearOutboxForOtherUsersSpy(...args),
  enqueueInspectionStart: (...args: unknown[]) =>
    enqueueInspectionStartSpy(...args),
  enqueueObservation: (...args: unknown[]) => enqueueObservationSpy(...args),
  enqueueCompletion: (...args: unknown[]) => enqueueCompletionSpy(...args),
  listPendingInspections: (..._args: unknown[]) =>
    Promise.resolve(mockPendingInspections),
  listPendingObservations: (..._args: unknown[]) =>
    Promise.resolve(mockPendingObservations),
  listPendingCompletions: (..._args: unknown[]) =>
    Promise.resolve(mockPendingCompletions),
  markInspectionSynced: (...args: unknown[]) =>
    markInspectionSyncedSpy(...args),
  markInspectionFailed: (...args: unknown[]) =>
    markInspectionFailedSpy(...args),
  markObservationPhotoUploaded: (...args: unknown[]) =>
    markObservationPhotoUploadedSpy(...args),
  markObservationSynced: (...args: unknown[]) =>
    markObservationSyncedSpy(...args),
  markObservationFailed: (...args: unknown[]) =>
    markObservationFailedSpy(...args),
  markCompletionSynced: (...args: unknown[]) =>
    markCompletionSyncedSpy(...args),
  markCompletionFailed: (...args: unknown[]) =>
    markCompletionFailedSpy(...args),
  rekeyObservation: (...args: unknown[]) => rekeyObservationSpy(...args),
  retryObservation: (...args: unknown[]) => retryObservationSpy(...args),
  retryCompletion: (...args: unknown[]) => retryCompletionSpy(...args),
}));

vi.mock('../utils/randomId', () => ({
  randomId: () => 'rid_fixed',
}));

function inspectionRecord(over: Partial<InspectionRecord> = {}): InspectionRecord {
  return {
    id: 'insp_1',
    templateId: 'tpl_altura_v1',
    responsibleUid: 'self',
    status: 'in_progress',
    startedAt: '2026-05-17T10:00:00.000Z',
    startedBy: 'u1',
    observations: [],
    ...over,
  };
}

function emptyState(): MockState {
  return {
    data: { inspections: [] },
    loading: false,
    error: null,
    refetch: refetchSpy,
  };
}

beforeEach(() => {
  mockSelectedProject = null;
  mockIsOnline = true;
  mockResp = emptyState();
  lastHookOpts = null;
  refetchSpy.mockReset();
  startInspectionSpy.mockReset();
  startInspectionSpy.mockResolvedValue(inspectionRecord({ id: 'rid_fixed' }));
  addObservationSpy.mockReset();
  addObservationSpy.mockResolvedValue({
    observationId: 'rid_fixed',
    recordedAt: '2026-05-17T10:05:00.000Z',
    recordedBy: 'u_inspector',
  });
  completeInspectionSpy.mockReset();
  completeInspectionSpy.mockResolvedValue(
    inspectionRecord({ id: 'insp_1', status: 'completed' }),
  );
  uploadInspectionPhotoSpy.mockReset();
  enqueueInspectionStartSpy.mockReset();
  enqueueInspectionStartSpy.mockResolvedValue(undefined);
  enqueueObservationSpy.mockReset();
  enqueueObservationSpy.mockResolvedValue(undefined);
  enqueueCompletionSpy.mockReset();
  enqueueCompletionSpy.mockResolvedValue(undefined);
  markInspectionSyncedSpy.mockReset();
  markInspectionSyncedSpy.mockResolvedValue(undefined);
  markInspectionFailedSpy.mockReset();
  markInspectionFailedSpy.mockResolvedValue(undefined);
  markObservationPhotoUploadedSpy.mockReset();
  markObservationPhotoUploadedSpy.mockResolvedValue(undefined);
  markObservationSyncedSpy.mockReset();
  markObservationSyncedSpy.mockResolvedValue(undefined);
  markObservationFailedSpy.mockReset();
  markObservationFailedSpy.mockResolvedValue(undefined);
  markCompletionSyncedSpy.mockReset();
  markCompletionSyncedSpy.mockResolvedValue(undefined);
  markCompletionFailedSpy.mockReset();
  markCompletionFailedSpy.mockResolvedValue(undefined);
  rekeyObservationSpy.mockReset();
  rekeyObservationSpy.mockResolvedValue(null);
  retryObservationSpy.mockReset();
  retryObservationSpy.mockResolvedValue(null);
  retryCompletionSpy.mockReset();
  retryCompletionSpy.mockResolvedValue(null);
  acquireFlushLockSpy.mockReset();
  acquireFlushLockSpy.mockReturnValue(true);
  releaseFlushLockSpy.mockReset();
  clearOutboxForOtherUsersSpy.mockReset();
  clearOutboxForOtherUsersSpy.mockResolvedValue(0);
  mockPendingInspections = [];
  mockPendingObservations = [];
  mockPendingCompletions = [];
});

describe('<OfflineInspection /> page wrapper (Fase F.6)', () => {
  it('renderiza el empty-state cuando no hay proyecto seleccionado', () => {
    mockSelectedProject = null;
    render(<OfflineInspection />);
    expect(
      screen.getByTestId('offline-inspection-page-empty'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/selecciona un proyecto/i),
    ).toBeInTheDocument();
  });

  it('renderiza loading mientras el hook trae datos', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = { data: null, loading: true, error: null, refetch: refetchSpy };
    render(<OfflineInspection />);
    expect(
      screen.getByTestId('offline-inspection-loading'),
    ).toBeInTheDocument();
  });

  it('muestra error con el mensaje del hook', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = {
      data: null,
      loading: false,
      error: new Error('Network down'),
      refetch: refetchSpy,
    };
    render(<OfflineInspection />);
    expect(
      screen.getByTestId('offline-inspection-error'),
    ).toBeInTheDocument();
    expect(screen.getByText(/Network down/i)).toBeInTheDocument();
  });

  it('renderiza la lista de inspecciones con el contador de observaciones', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = {
      data: {
        inspections: [
          inspectionRecord({
            id: 'insp_1',
            templateId: 'tpl_altura_v1',
            observations: [
              {
                observationId: 'o1',
                recordedAt: '2026-05-17T10:01:00.000Z',
                recordedBy: 'u1',
              },
              {
                observationId: 'o2',
                recordedAt: '2026-05-17T10:02:00.000Z',
                recordedBy: 'u1',
              },
            ],
          }),
        ],
      },
      loading: false,
      error: null,
      refetch: refetchSpy,
    };
    render(<OfflineInspection />);
    expect(screen.getByTestId('offline-inspection-list')).toBeInTheDocument();
    expect(
      screen.getByTestId('offline-inspection-card-insp_1'),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId('offline-inspection-card-insp_1-obs-count'),
    ).toHaveTextContent('2 observaciones');
    expect(screen.getByText(/Inspección Trabajo en Altura/i)).toBeInTheDocument();
  });

  it('cambia el filtro al hacer click en "Completadas" y refleja la opción en el hook', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = emptyState();
    render(<OfflineInspection />);
    expect(lastHookOpts).toMatchObject({ status: 'in_progress' });
    fireEvent.click(screen.getByTestId('offline-inspection-filter-completed'));
    expect(lastHookOpts).toMatchObject({ status: 'completed' });
    fireEvent.click(screen.getByTestId('offline-inspection-filter-all'));
    expect(lastHookOpts).toMatchObject({ status: 'all' });
  });

  it('abre el modal "Nueva inspección" y llama startInspection con el template, el caller uid (P2 #3) y un id generado', async () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = emptyState();
    render(<OfflineInspection />);
    fireEvent.click(screen.getByTestId('offline-inspection-new-btn'));
    expect(
      screen.getByTestId('offline-inspection-new-modal'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('offline-inspection-new-confirm'));
    await waitFor(() => {
      expect(startInspectionSpy).toHaveBeenCalledTimes(1);
    });
    expect(startInspectionSpy).toHaveBeenCalledWith(
      'p-1',
      expect.objectContaining({
        id: 'rid_fixed',
        templateId: 'tpl_altura_v1',
        responsibleUid: 'u_inspector',
      }),
    );
    expect(enqueueInspectionStartSpy).toHaveBeenCalledTimes(1);
    expect(enqueueInspectionStartSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'rid_fixed',
        projectId: 'p-1',
        templateId: 'tpl_altura_v1',
        responsibleUid: 'u_inspector',
      }),
    );
    expect(refetchSpy).toHaveBeenCalled();
  });

  it('Codex PR #322 P2 #1: muestra la nueva inspección como optimistic incluso con filtro "Completadas"', async () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = emptyState();
    render(<OfflineInspection />);
    fireEvent.click(screen.getByTestId('offline-inspection-filter-completed'));
    fireEvent.click(screen.getByTestId('offline-inspection-new-btn'));
    fireEvent.click(screen.getByTestId('offline-inspection-new-confirm'));
    await waitFor(() => {
      expect(
        screen.getByTestId('offline-inspection-detail-modal'),
      ).toBeInTheDocument();
    });
    expect(lastHookOpts).toMatchObject({ status: 'in_progress' });
  });

  it('Codex PR #322 P1 #3: cuando offline + el POST falla, la sesión queda en el outbox como pending', async () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockIsOnline = false;
    mockResp = emptyState();
    startInspectionSpy.mockRejectedValueOnce(new Error('Network down'));
    render(<OfflineInspection />);
    fireEvent.click(screen.getByTestId('offline-inspection-new-btn'));
    fireEvent.click(screen.getByTestId('offline-inspection-new-confirm'));
    await waitFor(() => {
      expect(enqueueInspectionStartSpy).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(markInspectionFailedSpy).toHaveBeenCalledWith(
        'rid_fixed',
        expect.stringContaining('Network down'),
      );
    });
    expect(markInspectionSyncedSpy).not.toHaveBeenCalled();
  });

  it('Codex PR #322 P2 #3: bloquea el inicio si el usuario no está autenticado', async () => {
    const firebaseMod = await import('../services/firebase');
    const originalUser = firebaseMod.auth.currentUser;
    Object.defineProperty(firebaseMod.auth, 'currentUser', {
      value: null,
      writable: true,
      configurable: true,
    });
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = emptyState();
    render(<OfflineInspection />);
    fireEvent.click(screen.getByTestId('offline-inspection-new-btn'));
    fireEvent.click(screen.getByTestId('offline-inspection-new-confirm'));
    await waitFor(() => {
      expect(
        screen.getByText(/iniciar sesión antes de iniciar una inspección/i),
      ).toBeInTheDocument();
    });
    expect(startInspectionSpy).not.toHaveBeenCalled();
    expect(enqueueInspectionStartSpy).not.toHaveBeenCalled();
    Object.defineProperty(firebaseMod.auth, 'currentUser', {
      value: originalUser,
      writable: true,
      configurable: true,
    });
  });

  it('abre el detalle al click sobre una card y permite agregar una observación', async () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = {
      data: {
        inspections: [
          inspectionRecord({ id: 'insp_open', observations: [] }),
        ],
      },
      loading: false,
      error: null,
      refetch: refetchSpy,
    };
    render(<OfflineInspection />);
    fireEvent.click(screen.getByTestId('offline-inspection-card-insp_open'));
    expect(
      screen.getByTestId('offline-inspection-detail-modal'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('offline-inspection-detail-save-obs'));
    await waitFor(() => {
      expect(
        screen.getByTestId('offline-inspection-detail-error'),
      ).toBeInTheDocument();
    });
    expect(addObservationSpy).not.toHaveBeenCalled();
    expect(enqueueObservationSpy).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('offline-inspection-detail-notes'), {
      target: { value: 'Falta señalética en pasillo norte.' },
    });
    fireEvent.click(screen.getByTestId('offline-inspection-detail-save-obs'));
    await waitFor(() => {
      expect(addObservationSpy).toHaveBeenCalledTimes(1);
    });
    expect(addObservationSpy).toHaveBeenCalledWith(
      'p-1',
      'insp_open',
      expect.objectContaining({
        observationId: 'rid_fixed',
        notes: 'Falta señalética en pasillo norte.',
      }),
    );
    expect(enqueueObservationSpy).toHaveBeenCalledTimes(1);
    expect(enqueueObservationSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        observationId: 'rid_fixed',
        inspectionId: 'insp_open',
        projectId: 'p-1',
        notes: 'Falta señalética en pasillo norte.',
      }),
    );
    expect(markObservationSyncedSpy).toHaveBeenCalledWith('rid_fixed');
  });

  it('Codex PR #322 P2 #2 + P42-06: re-keys with a fresh id cuando server devuelve 409 ApiError observation_id_conflict', async () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = {
      data: {
        inspections: [inspectionRecord({ id: 'insp_conflict', observations: [] })],
      },
      loading: false,
      error: null,
      refetch: refetchSpy,
    };
    addObservationSpy
      .mockRejectedValueOnce(
        new ApiError(
          'observation_id_conflict',
          'La operación se interrumpió porque otra persona modificó los mismos datos. Actualiza y vuelve a intentarlo.',
          409,
        ),
      )
      .mockResolvedValueOnce({
        observationId: 'rid_fixed',
        recordedAt: '2026-05-17T10:05:00.000Z',
        recordedBy: 'u_inspector',
      });
    render(<OfflineInspection />);
    fireEvent.click(
      screen.getByTestId('offline-inspection-card-insp_conflict'),
    );
    fireEvent.change(screen.getByTestId('offline-inspection-detail-notes'), {
      target: { value: 'Conflicted obs' },
    });
    fireEvent.click(screen.getByTestId('offline-inspection-detail-save-obs'));
    await waitFor(() => {
      expect(rekeyObservationSpy).toHaveBeenCalledTimes(1);
    });
    expect(rekeyObservationSpy).toHaveBeenCalledWith('rid_fixed', 'rid_fixed');
    await waitFor(() => {
      expect(addObservationSpy).toHaveBeenCalledTimes(2);
    });
  });

  it('Codex PR #322 P2 #4: deshabilita "Cerrar inspección" mientras hay observaciones pending en el outbox', async () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = {
      data: {
        inspections: [inspectionRecord({ id: 'insp_busy', observations: [] })],
      },
      loading: false,
      error: null,
      refetch: refetchSpy,
    };
    mockPendingObservations = [
      { observationId: 'obs_pending', inspectionId: 'insp_busy' },
    ];
    render(<OfflineInspection />);
    fireEvent.click(screen.getByTestId('offline-inspection-card-insp_busy'));
    await waitFor(() => {
      const btn = screen.getByTestId(
        'offline-inspection-detail-complete',
      ) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
    });
    fireEvent.click(screen.getByTestId('offline-inspection-detail-complete'));
    expect(completeInspectionSpy).not.toHaveBeenCalled();
    expect(screen.getByText(/Sincronizando 1 observaciones/i)).toBeInTheDocument();
  });
});

describe('<OfflineInspection /> — P42-03 photo Blob persistence and Storage upload', () => {
  it('enqueues photoBlob (NOT photoStoragePath: file.name) and posts the real Storage path after upload', async () => {
    mockSelectedProject = { id: 'p1', name: 'Faena Norte' };
    mockResp = {
      data: {
        inspections: [inspectionRecord({ id: 'i1', observations: [] })],
      },
      loading: false,
      error: null,
      refetch: refetchSpy,
    };
    const expectedPath = 'projects/p1/inspections/i1/observations/rid_fixed.jpg';
    uploadInspectionPhotoSpy.mockResolvedValueOnce({
      path: expectedPath,
      size: 10,
      contentType: 'image/jpeg',
    });
    addObservationSpy.mockResolvedValueOnce({
      observationId: 'rid_fixed',
      photoStoragePath: expectedPath,
      recordedAt: '2026-05-17T10:05:00.000Z',
      recordedBy: 'u_inspector',
    });

    render(<OfflineInspection />);
    fireEvent.click(screen.getByTestId('offline-inspection-card-i1'));

    const photoFile = new File(['fake-jpeg!'], 'foto.jpg', {
      type: 'image/jpeg',
    });
    fireEvent.change(screen.getByTestId('offline-inspection-detail-photo'), {
      target: { files: [photoFile] },
    });
    fireEvent.click(screen.getByTestId('offline-inspection-detail-save-obs'));

    await waitFor(() => {
      expect(addObservationSpy).toHaveBeenCalledTimes(1);
    });

    expect(enqueueObservationSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        observationId: 'rid_fixed',
        inspectionId: 'i1',
        projectId: 'p1',
        photoBlob: photoFile,
        photoContentType: 'image/jpeg',
        photoSize: photoFile.size,
      }),
    );
    const enqueuedArg = enqueueObservationSpy.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(enqueuedArg.photoStoragePath).toBeUndefined();

    expect(uploadInspectionPhotoSpy).toHaveBeenCalledWith({
      projectId: 'p1',
      inspectionId: 'i1',
      observationId: 'rid_fixed',
      blob: photoFile,
    });
    expect(markObservationPhotoUploadedSpy).toHaveBeenCalledWith('rid_fixed', {
      path: expectedPath,
      size: 10,
      contentType: 'image/jpeg',
    });

    expect(addObservationSpy).toHaveBeenCalledWith(
      'p1',
      'i1',
      expect.objectContaining({
        observationId: 'rid_fixed',
        photoStoragePath: expectedPath,
      }),
    );
    expect(markObservationSyncedSpy).toHaveBeenCalledWith('rid_fixed', {
      path: expectedPath,
      size: 10,
      contentType: 'image/jpeg',
    });
  });

  it('keeps the observation pending in outbox with humanized alert when photo upload fails', async () => {
    mockSelectedProject = { id: 'p1', name: 'Faena Norte' };
    mockResp = {
      data: {
        inspections: [inspectionRecord({ id: 'i1', observations: [] })],
      },
      loading: false,
      error: null,
      refetch: refetchSpy,
    };
    uploadInspectionPhotoSpy.mockRejectedValueOnce(
      new Error('TypeError: Failed to fetch'),
    );

    render(<OfflineInspection />);
    fireEvent.click(screen.getByTestId('offline-inspection-card-i1'));

    const photoFile = new File(['fake-jpeg!'], 'foto.jpg', {
      type: 'image/jpeg',
    });
    fireEvent.change(screen.getByTestId('offline-inspection-detail-photo'), {
      target: { files: [photoFile] },
    });
    fireEvent.click(screen.getByTestId('offline-inspection-detail-save-obs'));

    await waitFor(() => {
      expect(markObservationFailedSpy).toHaveBeenCalledWith(
        'rid_fixed',
        expect.stringContaining('Failed to fetch'),
      );
    });
    expect(addObservationSpy).not.toHaveBeenCalled();
    expect(markObservationSyncedSpy).not.toHaveBeenCalled();

    const status = screen.getByTestId('offline-inspection-photo-status');
    expect(status.getAttribute('role')).toBe('alert');
    expect(status.textContent).toMatch(/reintentará/i);
    expect(status.textContent).not.toContain('TypeError: Failed to fetch');
  });

  it('real inspectionOutbox persists photoBlob and returns it via listPendingObservations across remount', async () => {
    vi.stubGlobal('indexedDB', undefined);
    try {
      const actualOutbox = await vi.importActual<
        typeof import('../services/inspections/inspectionOutbox')
      >('../services/inspections/inspectionOutbox');
      actualOutbox.__resetInspectionOutboxForTests();

      const blob = new Blob(['jpeg-bytes'], { type: 'image/jpeg' });
      await actualOutbox.enqueueObservation({
        observationId: 'o1',
        inspectionId: 'i1',
        projectId: 'p1',
        ownerUid: 'u_inspector',
        notes: 'Grieta en baranda',
        photoBlob: blob,
        recordedAt: '2026-05-17T10:10:00.000Z',
      });

      const pending = await actualOutbox.listPendingObservations(
        'i1',
        'u_inspector',
      );
      expect(pending).toHaveLength(1);
      expect(pending[0].photoBlob).toBe(blob);
      expect(pending[0].photoContentType).toBe('image/jpeg');
      expect(pending[0].photoSize).toBe(blob.size);
      expect(pending[0].photoStoragePath).toBeUndefined();

      actualOutbox.__resetInspectionOutboxForTests();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('<OfflineInspection /> — P42-06 structured 409 rekey, backoff & dead-letter', () => {
  it('readJsonResponse throws ApiError with structured code/status and preserves the exact human 409 message', async () => {
    const res = new Response(
      JSON.stringify({ error: 'observation_id_conflict' }),
      { status: 409, headers: { 'Content-Type': 'application/json' } },
    );

    let caught: unknown;
    try {
      await readJsonResponse(res);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toBeInstanceOf(Error);
    const apiErr = caught as ApiError;
    expect(apiErr.code).toBe('observation_id_conflict');
    expect(apiErr.status).toBe(409);
    expect(errorCodeOf(apiErr)).toBe('observation_id_conflict');
    expect(apiErr.message).toBe(
      'La operación se interrumpió porque otra persona modificó los mismos datos. Actualiza y vuelve a intentarlo.',
    );
  });

  it('flushOutbox rekeys on 409 ApiError(observation_id_conflict) without calling markObservationFailed', async () => {
    mockSelectedProject = { id: 'p1', name: 'Faena Norte' };
    mockIsOnline = true;
    mockResp = emptyState();
    mockPendingObservations = [
      {
        observationId: 'obs_old',
        inspectionId: 'i1',
        projectId: 'p1',
        notes: 'Nota conflictiva',
        recordedAt: '2026-05-17T10:00:00.000Z',
        status: 'pending',
        attempts: 0,
      },
    ];
    addObservationSpy.mockRejectedValueOnce(
      new ApiError(
        'observation_id_conflict',
        'La operación se interrumpió porque otra persona modificó los mismos datos. Actualiza y vuelve a intentarlo.',
        409,
      ),
    );

    render(<OfflineInspection />);

    await waitFor(() => {
      expect(rekeyObservationSpy).toHaveBeenCalledWith('obs_old', 'rid_fixed');
    });
    expect(markObservationFailedSpy).not.toHaveBeenCalled();
  });

  it('flushOutbox marks inspection_already_completed as dead-letter without infinite retries', async () => {
    mockSelectedProject = { id: 'p1', name: 'Faena Norte' };
    mockIsOnline = true;
    mockResp = emptyState();
    mockPendingObservations = [
      {
        observationId: 'obs_closed',
        inspectionId: 'i1',
        projectId: 'p1',
        notes: 'Nota tardía',
        recordedAt: '2026-05-17T10:00:00.000Z',
        status: 'pending',
        attempts: 0,
      },
    ];
    addObservationSpy.mockRejectedValueOnce(
      new ApiError(
        'inspection_already_completed',
        'La operación se interrumpió porque otra persona modificó los mismos datos. Actualiza y vuelve a intentarlo.',
        409,
      ),
    );

    render(<OfflineInspection />);

    await waitFor(() => {
      expect(markObservationFailedSpy).toHaveBeenCalledWith(
        'obs_closed',
        'inspection_already_completed',
        { deadLetter: true },
      );
    });
    expect(rekeyObservationSpy).not.toHaveBeenCalled();
    expect(markObservationSyncedSpy).not.toHaveBeenCalled();
  });

  it('skips dead-letter rows (attempts >= MAX) on flush and exposes manual Reintentar in detail modal', async () => {
    mockSelectedProject = { id: 'p1', name: 'Faena Norte' };
    mockIsOnline = true;
    mockResp = {
      data: {
        inspections: [inspectionRecord({ id: 'insp_dl', observations: [] })],
      },
      loading: false,
      error: null,
      refetch: refetchSpy,
    };
    mockPendingObservations = [
      {
        observationId: 'obs_dead',
        inspectionId: 'insp_dl',
        projectId: 'p1',
        notes: 'Hallazgo retenido',
        recordedAt: '2026-05-17T10:00:00.000Z',
        status: 'dead',
        attempts: 5,
        deadLetterAt: 1_700_000_000_000,
        lastError: 'inspection_already_completed',
      },
    ];

    render(<OfflineInspection />);

    await waitFor(() => {
      expect(acquireFlushLockSpy).toHaveBeenCalled();
    });
    expect(addObservationSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('offline-inspection-card-insp_dl'));
    const dlBox = await waitFor(() =>
      screen.getByTestId('offline-inspection-dead-letter-list'),
    );
    expect(dlBox.textContent).toContain('La inspección ya fue cerrada en el servidor');

    fireEvent.click(screen.getByTestId('offline-inspection-retry-obs_dead'));
    await waitFor(() => {
      expect(retryObservationSpy).toHaveBeenCalledWith('obs_dead');
    });
  });

  it('real inspectionOutbox applies exponential backoff and transitions to dead-letter at MAX_OBSERVATION_ATTEMPTS', async () => {
    vi.stubGlobal('indexedDB', undefined);
    vi.useFakeTimers();
    try {
      const baseTime = new Date('2026-06-15T12:00:00.000Z').getTime();
      vi.setSystemTime(baseTime);

      const actualOutbox = await vi.importActual<
        typeof import('../services/inspections/inspectionOutbox')
      >('../services/inspections/inspectionOutbox');
      actualOutbox.__resetInspectionOutboxForTests();

      await actualOutbox.enqueueObservation({
        observationId: 'o_backoff',
        inspectionId: 'i1',
        projectId: 'p1',
        recordedAt: '2026-06-15T12:00:00.000Z',
      });

      const observedDelays: number[] = [];
      for (let i = 1; i < actualOutbox.MAX_OBSERVATION_ATTEMPTS; i++) {
        await actualOutbox.markObservationFailed('o_backoff', `err-${i}`);
        const [row] = await actualOutbox.listPendingObservations('i1');
        expect(row.status).toBe('failed');
        expect(row.attempts).toBe(i);
        expect(row.deadLetterAt).toBeUndefined();
        expect(typeof row.nextAttemptAt).toBe('number');
        observedDelays.push(row.nextAttemptAt! - Date.now());
      }

      expect(observedDelays).toEqual([2_000, 4_000, 8_000, 16_000]);

      await actualOutbox.markObservationFailed('o_backoff', 'err-final');
      const [deadRow] = await actualOutbox.listPendingObservations('i1');
      expect(deadRow.status).toBe('dead');
      expect(deadRow.attempts).toBe(actualOutbox.MAX_OBSERVATION_ATTEMPTS);
      expect(deadRow.deadLetterAt).toBe(baseTime);
      expect(deadRow.nextAttemptAt).toBeUndefined();

      await actualOutbox.retryObservation('o_backoff');
      const [resetRow] = await actualOutbox.listPendingObservations('i1');
      expect(resetRow.status).toBe('pending');
      expect(resetRow.attempts).toBe(0);
      expect(resetRow.deadLetterAt).toBeUndefined();
      expect(resetRow.nextAttemptAt).toBeUndefined();

      actualOutbox.__resetInspectionOutboxForTests();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe('<OfflineInspection /> — P42-02 durable offline completion queue', () => {
  it('(a) queues completion when offline, keeps modal open with queued banner, and flushes start → obs → complete in order on reconnect', async () => {
    mockSelectedProject = { id: 'p1', name: 'Faena Norte' };
    mockIsOnline = false;
    mockResp = {
      data: {
        inspections: [inspectionRecord({ id: 'insp_off', observations: [] })],
      },
      loading: false,
      error: null,
      refetch: refetchSpy,
    };
    completeInspectionSpy.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    const { unmount } = render(<OfflineInspection />);
    fireEvent.click(screen.getByTestId('offline-inspection-card-insp_off'));
    fireEvent.click(screen.getByTestId('offline-inspection-detail-complete'));

    await waitFor(() => {
      expect(enqueueCompletionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'insp_off',
          projectId: 'p1',
          inspectionId: 'insp_off',
        }),
      );
    });
    await waitFor(() => {
      expect(markCompletionFailedSpy).toHaveBeenCalledTimes(1);
    });
    // Modal stays open (not closed as success) and shows queued notice.
    expect(screen.getByTestId('offline-inspection-detail-modal')).toBeInTheDocument();
    expect(screen.getByTestId('offline-inspection-complete-queued').textContent).toMatch(
      /Cierre en cola/i,
    );
    unmount();

    // Now reconnect with start + observation + completion in the outbox → flush in strict order.
    const order: string[] = [];
    startInspectionSpy.mockImplementation(async () => {
      order.push('start');
      return inspectionRecord({ id: 'insp_seq' });
    });
    addObservationSpy.mockImplementation(async () => {
      order.push('observe');
      return { observationId: 'obs_seq', recordedAt: '2026-05-17T10:02:00.000Z', recordedBy: 'u_inspector' };
    });
    completeInspectionSpy.mockImplementation(async () => {
      order.push('complete');
      return inspectionRecord({ id: 'insp_seq', status: 'completed' });
    });

    mockIsOnline = true;
    mockPendingInspections = [
      {
        id: 'insp_seq',
        projectId: 'p1',
        templateId: 'tpl_altura_v1',
        responsibleUid: 'u_inspector',
        startedAt: '2026-05-17T10:00:00.000Z',
      },
    ];
    mockPendingObservations = [
      {
        observationId: 'obs_seq',
        inspectionId: 'insp_seq',
        projectId: 'p1',
        notes: 'Hallazgo offline',
        recordedAt: '2026-05-17T10:01:00.000Z',
        status: 'pending',
        attempts: 0,
      },
    ];
    mockPendingCompletions = [
      {
        id: 'insp_seq',
        projectId: 'p1',
        inspectionId: 'insp_seq',
        completedAt: '2026-05-17T10:05:00.000Z',
        status: 'pending',
        attempts: 0,
      },
    ];

    render(<OfflineInspection />);
    await waitFor(() => {
      expect(markCompletionSyncedSpy).toHaveBeenCalledWith('insp_seq');
    });
    expect(order).toEqual(['start', 'observe', 'complete']);
  });

  it('(b) blocks closing when the inspection start is still pending in the outbox', async () => {
    mockSelectedProject = { id: 'p1', name: 'Faena Norte' };
    mockIsOnline = false;
    mockResp = {
      data: {
        inspections: [inspectionRecord({ id: 'insp_unstarted', observations: [] })],
      },
      loading: false,
      error: null,
      refetch: refetchSpy,
    };
    mockPendingInspections = [{ id: 'insp_unstarted' }];

    render(<OfflineInspection />);
    fireEvent.click(screen.getByTestId('offline-inspection-card-insp_unstarted'));

    await waitFor(() => {
      const btn = screen.getByTestId('offline-inspection-detail-complete') as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
    });
    fireEvent.click(screen.getByTestId('offline-inspection-detail-complete'));
    expect(enqueueCompletionSpy).not.toHaveBeenCalled();
    expect(completeInspectionSpy).not.toHaveBeenCalled();
  });

  it('(c) marks completion synced (no infinite retry) when server returns 409 inspection_already_completed', async () => {
    mockSelectedProject = { id: 'p1', name: 'Faena Norte' };
    mockIsOnline = true;
    mockResp = emptyState();
    mockPendingCompletions = [
      {
        id: 'insp_already',
        projectId: 'p1',
        inspectionId: 'insp_already',
        completedAt: '2026-05-17T10:05:00.000Z',
        status: 'pending',
        attempts: 0,
      },
    ];
    completeInspectionSpy.mockRejectedValueOnce(
      new ApiError('inspection_already_completed', 'Ya cerrada', 409),
    );

    render(<OfflineInspection />);
    await waitFor(() => {
      expect(markCompletionSyncedSpy).toHaveBeenCalledWith('insp_already');
    });
    expect(markCompletionFailedSpy).not.toHaveBeenCalled();
  });

  it('(d) real inspectionOutbox persists pending completions with backoff and manual retry', async () => {
    vi.stubGlobal('indexedDB', undefined);
    try {
      const actualOutbox = await vi.importActual<
        typeof import('../services/inspections/inspectionOutbox')
      >('../services/inspections/inspectionOutbox');
      actualOutbox.__resetInspectionOutboxForTests();

      await actualOutbox.enqueueCompletion({
        id: 'insp_c1',
        projectId: 'p1',
        inspectionId: 'insp_c1',
        ownerUid: 'u_inspector',
        completedAt: '2026-06-15T12:00:00.000Z',
      });
      expect(await actualOutbox.listPendingCompletions('u_inspector')).toHaveLength(1);

      await actualOutbox.markCompletionFailed('insp_c1', 'offline');
      const [failed] = await actualOutbox.listPendingCompletions('u_inspector');
      expect(failed.status).toBe('failed');
      expect(failed.attempts).toBe(1);
      expect(typeof failed.nextAttemptAt).toBe('number');

      await actualOutbox.retryCompletion('insp_c1');
      const [retried] = await actualOutbox.listPendingCompletions('u_inspector');
      expect(retried.status).toBe('pending');
      expect(retried.attempts).toBe(0);

      await actualOutbox.markCompletionSynced('insp_c1');
      expect(await actualOutbox.listPendingCompletions('u_inspector')).toHaveLength(0);

      actualOutbox.__resetInspectionOutboxForTests();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
