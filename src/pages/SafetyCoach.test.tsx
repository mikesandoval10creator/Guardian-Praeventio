// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FetchCoachZkContextResponse } from '../hooks/useCoachRag';
import { SafetyCoach } from './SafetyCoach';

const mocks = vi.hoisted(() => ({
  fetchCoachZkContext: vi.fn(),
  apiAuthHeader: vi.fn(async () => 'Bearer test-token'),
  user: { uid: 'u1' } as { uid: string } | null,
  selectedProject: { id: 'proj-1', name: 'Faena Norte' } as { id: string; name: string } | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: unknown) =>
      typeof fallback === 'string' ? fallback : _key,
  }),
}));

vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: mocks.user }),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mocks.selectedProject }),
}));

vi.mock('../services/firebase', () => ({
  auth: {},
  db: {},
  doc: vi.fn(() => ({})),
  getDoc: vi.fn(async () => ({ exists: () => false })),
}));

vi.mock('../lib/apiAuth', () => ({
  apiAuthHeader: mocks.apiAuthHeader,
}));

vi.mock('../hooks/useCoachRag', () => ({
  fetchCoachZkContext: mocks.fetchCoachZkContext,
}));

function buildZkResponse(
  overrides: Partial<FetchCoachZkContextResponse> = {},
): FetchCoachZkContextResponse {
  return {
    answer: 'Según el grafo, hay un riesgo abierto en sector norte [node-1].',
    provider: 'gemini',
    fallbackUsed: false,
    isEmpty: false,
    keywords: ['riesgo'],
    groundingNodeIds: ['node-1'],
    relevantNodes: [
      {
        id: 'node-1',
        type: 'Riesgo',
        title: 'Trabajo en altura',
        description: 'Hallazgo abierto',
      },
    ],
    promptContext: '',
    systemInstructions: '',
    validation: { ok: true, citedIds: ['node-1'] },
    ...overrides,
  };
}

function renderCoach() {
  return render(
    <MemoryRouter>
      <SafetyCoach />
    </MemoryRouter>,
  );
}

function submitQuestion(text: string) {
  const input = screen.getByPlaceholderText('Pregunta al coach de seguridad…');
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
}

describe('SafetyCoach (PR F7-2)', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    mocks.fetchCoachZkContext.mockReset();
    mocks.apiAuthHeader.mockClear();
    mocks.user = { uid: 'u1' };
    mocks.selectedProject = { id: 'proj-1', name: 'Faena Norte' };
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('usa zk-context cuando hay nodos relevantes, renderiza deep-links y no llama a /api/coach/chat', async () => {
    mocks.fetchCoachZkContext.mockResolvedValueOnce(buildZkResponse());

    renderCoach();
    submitQuestion('¿Qué riesgos críticos hay hoy?');

    await waitFor(() => {
      expect(
        screen.getByText(/Según el grafo, hay un riesgo abierto en sector norte/),
      ).toBeTruthy();
    });

    expect(mocks.fetchCoachZkContext).toHaveBeenCalledWith('proj-1', {
      question: '¿Qué riesgos críticos hay hoy?',
      contextUid: 'u1',
      generateAnswer: true,
    });
    const link = screen.getByRole('link', { name: 'Trabajo en altura' });
    expect(link.getAttribute('href')).toBe('/risk-network?node=node-1');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cae a /api/coach/chat (enviando projectId) cuando zk-context responde isEmpty: true', async () => {
    mocks.fetchCoachZkContext.mockResolvedValueOnce(
      buildZkResponse({
        isEmpty: true,
        answer: 'no tengo info en el grafo del tenant',
        relevantNodes: [],
        groundingNodeIds: [],
      }),
    );
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ response: 'Respuesta general del coach.' }),
    });

    renderCoach();
    submitQuestion('¿Cómo mejorar mi racha?');

    await waitFor(() => {
      expect(screen.getByText('Respuesta general del coach.')).toBeTruthy();
    });

    expect(mocks.fetchCoachZkContext).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/coach/chat',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          message: '¿Cómo mejorar mi racha?',
          projectId: 'proj-1',
          projectContext: { id: 'proj-1', name: 'Faena Norte' },
        }),
      }),
    );
    expect(
      screen.queryByText('no tengo info en el grafo del tenant'),
    ).toBeNull();
  });

  it('cae silenciosamente a /api/coach/chat si zk-context falla', async () => {
    mocks.fetchCoachZkContext.mockRejectedValueOnce(new Error('tenant_not_found'));
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ response: 'Fallback disponible.' }),
    });

    renderCoach();
    submitQuestion('Explícame la Ley 16.744');

    await waitFor(() => {
      expect(screen.getByText('Fallback disponible.')).toBeTruthy();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByText(/Hubo un error al conectar con el coach/),
    ).toBeNull();
  });
});
