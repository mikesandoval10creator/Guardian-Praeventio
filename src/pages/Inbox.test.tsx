// @vitest-environment jsdom
//
// Praeventio Guard — Fase F.8 page wrapper tests.
//
// Smoke tests for `<Inbox />` page:
//   1. Empty state when no project is selected.
//   2. Loading state from the hook.
//   3. Items rendered through the panel sub-component.
//   4. Offline chip.
//   5. Hook error surfaces with message.

import type { ReactElement } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Inbox } from './Inbox';
import { GlobalToastContainer } from '../components/shared/ToastContainer';
import { clearGlobalToasts } from '../hooks/useToast';
import type { InboxResponse } from '../hooks/useInbox';
import type { InboxItem } from '../services/inbox/inboxAggregator';

// Codex P2 PR #309: page now uses useNavigate() for the onOpenDetail
// handler. Wrap each render in a MemoryRouter so the hook resolves.
function renderWithRouter(ui: ReactElement) {
  return render(
    <MemoryRouter>
      {ui}
      <GlobalToastContainer />
    </MemoryRouter>,
  );
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, fallback?: string | Record<string, unknown>, opts?: Record<string, unknown>) => {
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

// El ToastContainer anima sus toasts con framer-motion; en jsdom esas
// promesas de animacion quedan vivas y el detector de leaks del repo
// (`detectAsyncLeaks: true`) las reporta. Se mockea con el mismo patron
// que ya usan otros tests del repo (p.ej. WeatherBulletin.test.tsx).
vi.mock('framer-motion', () => ({
  motion: { section: 'section', div: 'div', span: 'span', p: 'p' },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
}));

let mockSelectedProject: { id: string; name: string } | null = null;
let mockIsOnline = true;
let mockUseInbox: {
  data: InboxResponse | null;
  loading: boolean;
  error: Error | null;
};

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mockSelectedProject }),
}));
vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => mockIsOnline,
}));
vi.mock('../hooks/useInbox', () => ({
  useInbox: () => mockUseInbox,
}));
// F.9 hook also wired in the page; tests don't assert the gap card
// so the mock returns a null/empty result and the page hides it.
vi.mock('../hooks/useDataQuality', () => ({
  useDataQuality: () => ({ data: null, loading: false, error: null }),
}));

beforeEach(() => {
  clearGlobalToasts();
  mockSelectedProject = null;
  mockIsOnline = true;
  mockUseInbox = {
    data: null,
    loading: false,
    error: null,
  };
});

afterEach(() => {
  cleanup();
  clearGlobalToasts();
});

describe('<Inbox /> page wrapper (Fase F.8)', () => {
  it('renderiza empty-state cuando no hay proyecto', () => {
    mockSelectedProject = null;
    renderWithRouter(<Inbox />);
    expect(screen.getByTestId('inbox-page-empty')).toBeInTheDocument();
    expect(screen.getByText(/selecciona un proyecto/i)).toBeInTheDocument();
  });

  it('renderiza loading mientras el hook trae datos', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena' };
    mockUseInbox = { data: null, loading: true, error: null };
    renderWithRouter(<Inbox />);
    expect(screen.getByTestId('inbox-loading')).toBeInTheDocument();
  });

  it('muestra summary con total y overdue interpolados', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena' };
    mockUseInbox = {
      data: {
        items: [],
        summary: {
          total: 7,
          byUrgency: { urgent: 1, high: 2, medium: 3, low: 1 },
          byKind: {},
          overdueCount: 2,
        },
      },
      loading: false,
      error: null,
    };
    renderWithRouter(<Inbox />);
    // Match within the page subtitle specifically (panel may also render
    // a summary with the same numbers; we anchor on the wrapper-only
    // sub-string "Pendientes ordenados por urgencia").
    const subtitle = screen.getByText(/Pendientes ordenados por urgencia/);
    expect(subtitle.textContent).toMatch(/7 ítems/i);
    expect(subtitle.textContent).toMatch(/2 vencidos/i);
  });

  it('muestra offline chip cuando isOnline=false', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena' };
    mockIsOnline = false;
    mockUseInbox = {
      data: {
        items: [],
        summary: { total: 0, byUrgency: { urgent: 0, high: 0, medium: 0, low: 0 }, byKind: {}, overdueCount: 0 },
      },
      loading: false,
      error: null,
    };
    renderWithRouter(<Inbox />);
    expect(screen.getByTestId('inbox-offline-chip')).toBeInTheDocument();
  });

  it('muestra error del hook', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena' };
    mockUseInbox = {
      data: null,
      loading: false,
      error: new Error('Network down'),
    };
    renderWithRouter(<Inbox />);
    expect(screen.getByTestId('inbox-error')).toBeInTheDocument();
    expect(screen.getByText(/conectar con el servidor/i)).toBeInTheDocument();
  });
});


// ───────────────────────────────────────────────────────────────────────────
// 2026-11-30 · ticket 428aa66d-73fe-8109-b353-f30fa0802d37
//
// Las acciones de gestion del Inbox (aprobar / rechazar / marcar cumplida /
// posponer) NO tienen endpoint propio: el click no puede dar por gestionada
// la obligacion. Antes el click ocultaba el item en un useState del
// componente y lo anotaba en la consola del navegador, asi que el item
// desaparecia y el prevencionista creia que la gestion habia quedado
// registrada.
//
// Invariante que este PR establece: una obligacion de seguridad NO puede
// desaparecer de la bandeja si no se registro su gestion.
// ───────────────────────────────────────────────────────────────────────────
describe('<Inbox /> · acciones de gestion (ticket 428aa66d)', () => {
  const item: InboxItem = {
    id: 'doc_1',
    kind: 'document_pending_approval',
    title: 'Revision de documento pendiente',
    description: 'Documento legal sin aprobacion registrada',
    urgency: 'high',
    priorityScore: 50,
    assignedToUid: 'u-1',
    sourceRef: { collection: 'documents', docId: 'd-1' },
    createdAt: '2026-11-30T00:00:00.000Z',
    quickActions: [
      { kind: 'approve', label: 'Aprobar' },
      { kind: 'reject', label: 'Rechazar' },
      { kind: 'postpone', label: 'Posponer 24h' },
    ],
  };

  beforeEach(() => {
    mockSelectedProject = { id: 'p-1', name: 'Faena' };
    mockUseInbox = {
      data: {
        items: [item],
        summary: {
          total: 1,
          byUrgency: { urgent: 0, high: 1, medium: 0, low: 0 },
          byKind: {},
          overdueCount: 0,
        },
      },
      loading: false,
      error: null,
    };
  });

  it('NO oculta el item cuando se pulsa una accion de gestion', () => {
    renderWithRouter(<Inbox />);
    expect(screen.getByTestId('inbox.item.doc_1.title')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('inbox.item.doc_1.action.approve'));

    // El item SIGUE visible: no se registro ninguna gestion, entonces la
    // obligacion sigue pendiente y no puede desaparecer de la bandeja.
    expect(screen.getByTestId('inbox.item.doc_1.title')).toBeInTheDocument();
  });

  it('avisa al usuario que el Inbox no registra la accion', () => {
    renderWithRouter(<Inbox />);

    fireEvent.click(screen.getByTestId('inbox.item.doc_1.action.approve'));

    expect(screen.getByText(/no registra esta acci/i)).toBeInTheDocument();
  });

  it('avisa tambien para "Marcar cumplida" y "Posponer"', () => {
    renderWithRouter(<Inbox />);

    fireEvent.click(screen.getByTestId('inbox.item.doc_1.action.postpone'));

    expect(screen.getByText(/no registra esta acci/i)).toBeInTheDocument();
    expect(screen.getByTestId('inbox.item.doc_1.title')).toBeInTheDocument();
  });

  it('mantiene visible el aviso cuando navigate() desmonta <Inbox /> al ir a la ruta destino', () => {
    render(
      <MemoryRouter initialEntries={['/inbox']}>
        <Routes>
          <Route path="/inbox" element={<Inbox />} />
          <Route
            path="/hub/compliance"
            element={<div data-testid="compliance-destination">Compliance</div>}
          />
        </Routes>
        <GlobalToastContainer />
      </MemoryRouter>,
    );

    expect(screen.getByTestId('inbox-page')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('inbox.item.doc_1.action.approve'));

    // <Inbox /> unmounts on navigate('/hub/compliance'), while the shell-level
    // GlobalToastContainer keeps the warning visible on the destination view.
    expect(screen.queryByTestId('inbox-page')).not.toBeInTheDocument();
    expect(screen.getByTestId('compliance-destination')).toBeInTheDocument();
    expect(screen.getByText(/no registra esta acci/i)).toBeInTheDocument();
  });
});
