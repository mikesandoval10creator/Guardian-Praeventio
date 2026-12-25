// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { declareChange, submitForReview } from '../services/changeMgmt/operationalChangeService';
import { OperationalChanges } from './OperationalChanges';

const runtime = vi.hoisted(() => ({
  project: { id: 'A', name: 'Alpha' } as { id: string; name: string } | null,
  user: { uid: 'hse', customClaims: { role: 'prevencionista' } } as { uid: string; customClaims?: { role: string } } | null,
  userRole: 'prevencionista' as string | undefined,
  changesByProject: {} as Record<string, any[]>,
}));
const api = vi.hoisted(() => ({
  list: vi.fn(async (projectId: string) => ({
    items: runtime.changesByProject[projectId] ?? [],
    summaries: [],
    hasMore: false,
  })),
  decide: vi.fn(async () => ({})),
  revert: vi.fn(async () => ({})),
  verify: vi.fn(async () => ({})),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback: unknown) => typeof fallback === 'string' ? fallback : ((fallback as { defaultValue?: string } | undefined)?.defaultValue ?? key) }),
}));
vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: runtime.user, userRole: runtime.userRole }),
}));
vi.mock('../contexts/ProjectContext', () => ({ useProject: () => ({ selectedProject: runtime.project }) }));
vi.mock('../services/changeMgmt/operationalChangeApi', () => ({
  listChangesApi: api.list,
  declareChangeApi: vi.fn(), acknowledgeChangeApi: vi.fn(), submitChangeApi: vi.fn(),
  decideChangeApi: api.decide, activateChangeApi: vi.fn(), verifyChangeApi: api.verify,
  revertChangeApi: api.revert,
}));

function fixture() {
  return submitForReview(declareChange({
    projectId: 'A', kind: 'procedure', whatChanged: 'Cambiar procedimiento de izaje',
    previousValue: 'v1', newValue: 'v2', rationale: 'Validación preventiva del procedimiento',
    impact: 'low', affectedWorkerUids: [], declaredByUid: 'creator', declaredByRole: 'supervisor',
    effectiveFrom: '2026-05-25T08:00:00Z', now: new Date('2026-05-24T10:00:00Z'),
  }), 'creator', new Date('2026-05-24T11:00:00Z'));
}

beforeEach(() => {
  runtime.project = { id: 'A', name: 'Alpha' };
  runtime.user = { uid: 'hse', customClaims: { role: 'prevencionista' } };
  runtime.userRole = 'prevencionista';
  runtime.changesByProject = {};
  api.list.mockReset().mockImplementation(async (projectId: string) => ({
    items: runtime.changesByProject[projectId] ?? [],
    summaries: [],
    hasMore: false,
  }));
  api.decide.mockReset().mockImplementation(async () => ({}));
  api.revert.mockReset().mockImplementation(async () => ({}));
  api.verify.mockReset().mockImplementation(async () => ({}));
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('OperationalChanges project scope', () => {
  it('invalidates an approval modal when selected project changes A → B', async () => {
    const change = fixture();
    runtime.changesByProject = { A: [change], B: [] };
    const view = render(<OperationalChanges />);
    await screen.findByRole('button', { name: 'Aprobar' });
    fireEvent.click(screen.getByRole('button', { name: 'Aprobar' }));
    expect(screen.getByRole('dialog')).toBeTruthy();

    runtime.project = { id: 'B', name: 'Beta' };
    view.rerender(<OperationalChanges />);
    await act(async () => {});

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('Cambiar procedimiento de izaje')).toBeNull();
    expect(api.decide).not.toHaveBeenCalled();
  });

  it('does not resurrect project A action after A → B → A', async () => {
    runtime.changesByProject = { A: [fixture()], B: [] };
    const view = render(<OperationalChanges />);
    await screen.findByRole('button', { name: 'Aprobar' });
    fireEvent.click(screen.getByRole('button', { name: 'Aprobar' }));

    runtime.project = { id: 'B', name: 'Beta' };
    view.rerender(<OperationalChanges />);
    runtime.project = { id: 'A', name: 'Alpha' };
    view.rerender(<OperationalChanges />);
    await act(async () => {});

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.decide).not.toHaveBeenCalled();
  });

  it('does not submit an MOC action twice while the first confirmation is in flight', async () => {
    let releaseDecision!: () => void;
    const pendingDecision = new Promise<Record<string, never>>(resolve => {
      releaseDecision = () => resolve({});
    });
    api.decide.mockReturnValue(pendingDecision);
    runtime.changesByProject = { A: [fixture()] };
    const view = render(<OperationalChanges />);
    await screen.findByRole('button', { name: 'Aprobar' });
    fireEvent.click(screen.getByRole('button', { name: 'Aprobar' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Aprobación preventiva suficiente' } });
    const confirm = within(dialog).getByRole('button', { name: 'Aprobar' });
    act(() => {
      fireEvent.click(confirm);
      fireEvent.click(confirm);
    });
    expect(api.decide).toHaveBeenCalledTimes(1);
    await act(async () => { releaseDecision(); await pendingDecision; });
    view.unmount();
  });

  it.each([
    { kind: 'reject', label: 'Rechazar', status: 'pending_review' },
    { kind: 'revert', label: 'Revertir', status: 'in_effect' },
    { kind: 'verify', label: 'Verificar efectividad', status: 'in_effect' },
  ] as const)('invalidates the $kind modal on project change', async ({ label, status }) => {
    const change = { ...fixture(), status };
    runtime.changesByProject = { A: [change], B: [] };
    const view = render(<OperationalChanges />);
    await screen.findByRole('button', { name: label });
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    runtime.project = { id: 'B', name: 'Beta' };
    view.rerender(<OperationalChanges />);
    await act(async () => {});
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.decide).not.toHaveBeenCalled();
    expect(api.revert).not.toHaveBeenCalled();
    expect(api.verify).not.toHaveBeenCalled();
  });
});

describe('OperationalChanges role derivation (Audit-2026-09-30)', () => {
  it.each(['prevencionista', 'supervisor', 'gerente', 'admin'] as const)(
    'shows Aprobar button when FirebaseContext userRole="%s" and user has NO customClaims',
    async (role) => {
      runtime.user = { uid: 'hse' };
      runtime.userRole = role;
      runtime.changesByProject = { A: [fixture()] };

      const view = render(<OperationalChanges />);
      const approveBtn = await screen.findByRole('button', { name: 'Aprobar' });
      expect(approveBtn).toBeTruthy();
      view.unmount();
    },
  );

  it('falls back to operador (hides Aprobar) when userRole is empty/undefined and user has no customClaims', async () => {
    runtime.user = { uid: 'op-1' };
    runtime.userRole = '';
    runtime.changesByProject = { A: [fixture()] };

    const view = render(<OperationalChanges />);
    await screen.findByText('Cambiar procedimiento de izaje');
    expect(screen.queryByRole('button', { name: 'Aprobar' })).toBeNull();
    view.unmount();
  });

  it('preserves fallback to user.customClaims.role when context userRole is empty', async () => {
    runtime.user = { uid: 'sup-legacy', customClaims: { role: 'supervisor' } };
    runtime.userRole = '';
    runtime.changesByProject = { A: [fixture()] };

    const view = render(<OperationalChanges />);
    const approveBtn = await screen.findByRole('button', { name: 'Aprobar' });
    expect(approveBtn).toBeTruthy();
    view.unmount();
  });
});
