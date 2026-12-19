// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const H = vi.hoisted(() => ({
  language: 'es-CL',
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, fallback?: string) => fallback ?? _k,
    i18n: { language: H.language },
  }),
}));

import { Terms } from './Terms';

describe('<Terms /> (P09)', () => {
  beforeEach(() => {
    H.language = 'es-CL';
  });

  afterEach(() => {
    cleanup();
  });

  it('renders exact UTC date without off-by-one timezone shift and shows visible draft banner', () => {
    render(
      <MemoryRouter>
        <Terms />
      </MemoryRouter>,
    );
    expect(screen.getByText(/21 de junio de 2026/i)).toBeInTheDocument();
    expect(screen.queryByText(/20 de junio de 2026/i)).not.toBeInTheDocument();
    expect(screen.getByTestId('terms-draft-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('terms-locale-notice')).not.toBeInTheDocument();
  });

  it('shows es-CL scope notice when active UI locale is non-Spanish', () => {
    H.language = 'en';
    render(
      <MemoryRouter>
        <Terms />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('terms-locale-notice')).toBeInTheDocument();
  });
});
