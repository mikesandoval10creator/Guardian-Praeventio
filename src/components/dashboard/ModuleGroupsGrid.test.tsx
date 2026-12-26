// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { ModuleGroupsGrid } from './ModuleGroupsGrid';
import { moduleGroups } from './moduleGroups';
import { hubsData, ModuleHub } from '../../pages/ModuleHub';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_k: string, d?: string) => d ?? _k }) }));
vi.mock('../../contexts/ProjectContext', () => ({ useProject: () => ({ selectedProject: null }) }));
vi.mock('../../hooks/useRiskEngine', () => ({ useRiskEngine: () => ({ nodes: [] }) }));
vi.mock('../../services/geminiService', () => ({ generateModuleRecommendations: vi.fn() }));

function LocationDisplay() {
  const l = useLocation();
  return <div data-testid="loc">{l.pathname}</div>;
}

function renderGrid() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <ModuleGroupsGrid />
      <LocationDisplay />
    </MemoryRouter>,
  );
}

describe('ModuleGroupsGrid (carrusel → página dedicada, glove-friendly)', () => {
  it('expone cada grupo UNA sola vez a accesibilidad (la copia del marquee es aria-hidden)', () => {
    renderGrid();
    const first = moduleGroups[0];
    const matches = screen.getAllByRole('button', { name: new RegExp(first.title, 'i') });
    expect(matches.length).toBe(1);
  });
  it('el heading no fuerza uppercase ni usa zinc hardcodeado', () => {
    const { container } = renderGrid();
    const heading = screen.getByRole('heading', { name: /módulos/i });
    expect(heading.className).not.toMatch(/uppercase/);
    expect(container.innerHTML).not.toMatch(/dark:text-white/);
  });
  // [Hy3-audit 3c4aa66d-73fe-8172-a14d-d88f510a03d5 reabierto 2026-08-24]:
  // Old test only clicked moduleGroups[0]; broken destinations for the
  // other 9 would slip through. Add a parametrized assertion of catalog
  // exhaustivity so a missing hubsData[id] for any group fails the test.
  //
  // Resolved by ticket 3c4aa66d-73fe-817d-a452-f82c0cf80563: all 4 missing
  // hubs (knowledge/ai-coach/innovation/administration) now live in hubsData,
  // so this assertion is active (`it`, no longer `it.fails`).
  it('every moduleGroup has a corresponding hub in hubsData (exhaustividad del catálogo)', () => {
    expect(moduleGroups.length).toBeGreaterThan(1);
    const missing = moduleGroups.filter((g) => !hubsData[g.id]);
    expect(missing).toEqual([]);
  });
  it('el hub knowledge NO expone /zettelkasten (PR 1B: la superficie es Red Neuronal)', () => {
    expect(hubsData['knowledge'].items.some((i: any) => i.path === '/zettelkasten')).toBe(false);
  });
  it('renderiza ModuleHub para id="knowledge" sin mostrar modulehub-notfound', () => {
    const { unmount } = render(
      <MemoryRouter initialEntries={['/hub/knowledge']}>
        <Routes>
          <Route path="/hub/:id" element={<ModuleHub />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.queryByTestId('modulehub-notfound')).toBeNull();
    // PR 1B — el usuario NUNCA lee "Zettelkasten"
    expect(screen.queryByText('Zettelkasten')).toBeNull();
    expect(screen.getByText('Red Neuronal')).toBeTruthy();
    unmount();
  });
  it('al tocar CADA grupo se navega a /hub/:id (parametrized, not only first)', () => {
    expect(moduleGroups.length).toBeGreaterThan(0);
    for (const g of moduleGroups) {
      // Each iteration: fresh render so click handlers reset.
      const { unmount } = renderGrid();
      const btn = screen.getByRole('button', { name: new RegExp(g.title, 'i') });
      fireEvent.click(btn);
      expect(screen.getByTestId('loc').textContent).toBe(`/hub/${g.id}`);
      unmount();
    }
  });
});
