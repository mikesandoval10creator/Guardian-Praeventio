// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import enCommon from '../../i18n/locales/en/common.json';
import esCommon from '../../i18n/locales/es/common.json';
import ptBrCommon from '../../i18n/locales/pt-BR/common.json';
import { EmergencyBrigadePanel } from './EmergencyBrigadePanel.js';
import type {
  BrigadeMember,
  EmergencyResource,
} from '../../services/emergencyBrigade/emergencyBrigadeService.js';

// Resolve keys against the real `en/common.json` bundle and mirror i18next's
// `returnObjects: false` error when a caller accidentally passes a namespace
// object key (the exact defect P29-i18n that a fallback-only mock hid).
function resolveEnKey(key: string, fallback?: string | Record<string, unknown>): string {
  const value = key
    .split('.')
    .reduce<unknown>(
      (acc, part) =>
        acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined,
      enCommon,
    );
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object') {
    return `key '${key} (en)' returned an object instead of string.`;
  }
  return typeof fallback === 'string' ? fallback : key;
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, fallback?: string | Record<string, unknown>) => resolveEnKey(k, fallback),
  }),
}));

function member(over: Partial<BrigadeMember> & { workerUid: string }): BrigadeMember {
  return {
    workerUid: over.workerUid,
    role: over.role ?? 'brigade_chief',
    trainedAt: over.trainedAt ?? '2026-01-01T00:00:00Z',
    trainingValidYears: 2,
    active: true,
  };
}

function resource(id: string, operational: boolean = true): EmergencyResource {
  return {
    id,
    kind: 'extinguisher',
    location: 'A',
    lastInspectedAt: '2026-05-01',
    nextExpirationAt: new Date(Date.now() + 365 * 86_400_000).toISOString(),
    operational,
  };
}

describe('<EmergencyBrigadePanel />', () => {
  it('meets minimum si chief + first_aid + fire', () => {
    render(
      <EmergencyBrigadePanel
        members={[
          member({ workerUid: 'a', role: 'brigade_chief' }),
          member({ workerUid: 'b', role: 'first_aid' }),
          member({ workerUid: 'c', role: 'fire_response' }),
        ]}
        resources={[]}
        requirements={[]}
      />,
    );
    expect(screen.getByTestId('brigade-meets-minimum')).toBeInTheDocument();
  });

  it('coverage fail si falta rol', () => {
    render(
      <EmergencyBrigadePanel
        members={[member({ workerUid: 'a', role: 'brigade_chief' })]}
        resources={[]}
        requirements={[]}
      />,
    );
    expect(screen.getByTestId('brigade-coverage-fail')).toBeInTheDocument();
  });

  it('muestra gaps de recursos', () => {
    render(
      <EmergencyBrigadePanel
        members={[]}
        resources={[resource('r1')]}
        requirements={[{ kind: 'extinguisher', minimumCount: 5 }]}
      />,
    );
    expect(screen.getByTestId('brigade-coverage-gaps')).toBeInTheDocument();
  });

  it('no renderiza el error de i18next por clave objeto en el header de recursos', () => {
    render(
      <EmergencyBrigadePanel
        members={[]}
        resources={[]}
        requirements={[]}
      />,
    );
    const resourcesSection = screen.getByTestId('brigade-resources');
    expect(resourcesSection.textContent).not.toMatch(/returned an object/i);
    expect(resourcesSection.textContent).toContain('Resources (0%)');
  });

  it('brigade.resources.title es un string en los 3 locales (es, en, pt-BR)', () => {
    const locales = [
      { code: 'es', bundle: esCommon },
      { code: 'en', bundle: enCommon },
      { code: 'pt-BR', bundle: ptBrCommon },
    ];
    for (const { bundle } of locales) {
      expect(typeof bundle.brigade.resources).toBe('object');
      expect(typeof bundle.brigade.resources.title).toBe('string');
      expect(bundle.brigade.resources.title.length).toBeGreaterThan(0);
    }
  });
});
